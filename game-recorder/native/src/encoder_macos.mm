#include "encoder.h"

#import <AVFoundation/AVFoundation.h>
#import <VideoToolbox/VideoToolbox.h>
#include <pthread.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static std::string describe(NSError *e, const char *fallback) {
	return e ? std::string(e.localizedDescription.UTF8String ?: fallback) : std::string(fallback);
}

class MacEncoder : public Encoder {
	AVAssetWriter *writer = nil;
	AVAssetWriterInput *input = nil;
	AVAssetWriterInputPixelBufferAdaptor *adaptor = nil;
	EncoderSettings s;

public:
	~MacEncoder() override {
		if (writer && writer.status == AVAssetWriterStatusWriting) {
			[writer cancelWriting];
		}
	}

	bool open(const std::string &path, const EncoderSettings &settings) {
		s = settings;
		@autoreleasepool {
			NSError *e = nil;
			NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path.c_str()]];
			writer = [[AVAssetWriter alloc] initWithURL:url fileType:AVFileTypeMPEG4 error:&e];
			if (!writer) {
				error = describe(e, "could not create the video file");
				return false;
			}
			writer.shouldOptimizeForNetworkUse = YES; // moov before mdat
			NSDictionary *video = @{
				AVVideoCodecKey : AVVideoCodecTypeH264,
				AVVideoWidthKey : @(s.width),
				AVVideoHeightKey : @(s.height),
				AVVideoEncoderSpecificationKey : @{
					(id)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder : @(s.hardware)
				},
				AVVideoCompressionPropertiesKey : @{
					AVVideoAverageBitRateKey : @(s.kbps * 1000),
					AVVideoExpectedSourceFrameRateKey : @(s.fps),
					AVVideoMaxKeyFrameIntervalDurationKey : @2,
					AVVideoAllowFrameReorderingKey : @NO,
					AVVideoProfileLevelKey : AVVideoProfileLevelH264MainAutoLevel
				}
			};
			if (![writer canApplyOutputSettings:video forMediaType:AVMediaTypeVideo]) {
				error = "the system refused the video settings";
				return false;
			}
			input = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:video];
			input.expectsMediaDataInRealTime = YES;
			adaptor = [AVAssetWriterInputPixelBufferAdaptor
					assetWriterInputPixelBufferAdaptorWithAssetWriterInput:input
											   sourcePixelBufferAttributes:@{
												   (id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_32BGRA),
												   (id)kCVPixelBufferWidthKey : @(s.width),
												   (id)kCVPixelBufferHeightKey : @(s.height)
											   }];
			[writer addInput:input];
			if (![writer startWriting]) {
				error = describe(writer.error, "could not start the video file");
				return false;
			}
			[writer startSessionAtSourceTime:kCMTimeZero];
		}
		return true;
	}

	bool write(const uint8_t *rgba, int64_t at_us) override {
		@autoreleasepool {
			for (int waited = 0; !input.readyForMoreMediaData; waited++) {
				if (waited > 2000 || writer.status != AVAssetWriterStatusWriting) {
					error = describe(writer.error, "the encoder stopped taking frames");
					return false;
				}
				usleep(1000);
			}
			CVPixelBufferRef buffer = nullptr;
			if (!adaptor.pixelBufferPool ||
					CVPixelBufferPoolCreatePixelBuffer(nullptr, adaptor.pixelBufferPool, &buffer) != kCVReturnSuccess) {
				error = "no picture buffer from the encoder";
				return false;
			}
			CVPixelBufferLockBaseAddress(buffer, 0);
			uint8_t *base = (uint8_t *)CVPixelBufferGetBaseAddress(buffer);
			const size_t stride = CVPixelBufferGetBytesPerRow(buffer);
			for (int y = 0; y < s.height; y++) {
				const uint32_t *from = (const uint32_t *)(rgba + (size_t)y * s.width * 4);
				uint32_t *to = (uint32_t *)(base + y * stride);
				for (int x = 0; x < s.width; x++) {
					const uint32_t v = from[x];
					to[x] = (v & 0x0000ff00u) | 0xff000000u | ((v & 0xff) << 16) | ((v >> 16) & 0xff);
				}
			}
			CVPixelBufferUnlockBaseAddress(buffer, 0);
			const BOOL ok = [adaptor appendPixelBuffer:buffer withPresentationTime:CMTimeMake(at_us, 1000000)];
			CVPixelBufferRelease(buffer);
			if (!ok) {
				error = describe(writer.error, "the encoder refused a frame");
			}
			return ok;
		}
	}

	bool close(int64_t end_us) override {
		@autoreleasepool {
			if (writer.status != AVAssetWriterStatusWriting) {
				error = describe(writer.error, "the video file failed");
				return false;
			}
			[input markAsFinished];
			[writer endSessionAtSourceTime:CMTimeMake(end_us, 1000000)];
			dispatch_semaphore_t done = dispatch_semaphore_create(0);
			[writer finishWritingWithCompletionHandler:^{
				dispatch_semaphore_signal(done);
			}];
			dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
			if (writer.status != AVAssetWriterStatusCompleted) {
				error = describe(writer.error, "the video file could not be finished");
				return false;
			}
			return true;
		}
	}

	// AVAssetWriter does not say which encoder it took, so this is what was asked for.
	std::string kind() const override { return s.hardware ? "hardware allowed" : "software"; }
};

bool encoder_available(std::string &) { return true; }
bool encoder_hardware_by_default() { return true; }

std::unique_ptr<Encoder> encoder_open(const std::string &path, const EncoderSettings &settings, std::string &error) {
	auto e = std::make_unique<MacEncoder>();
	if (!e->open(path, settings)) {
		error = e->error;
		return nullptr;
	}
	return e;
}

void encoder_thread_begin() {
	pthread_setname_np("call_recorder");
	pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0); // the game comes first
}
void encoder_thread_end() {}

int64_t thread_cpu_us() { return clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) / 1000; }
int64_t process_cpu_us() {
	rusage r{};
	getrusage(RUSAGE_SELF, &r);
	return (r.ru_utime.tv_sec + r.ru_stime.tv_sec) * 1000000LL + r.ru_utime.tv_usec + r.ru_stime.tv_usec;
}
void remove_file(const std::string &path) { unlink(path.c_str()); }
int64_t file_size(const std::string &path) {
	struct stat st{};
	return stat(path.c_str(), &st) == 0 ? (int64_t)st.st_size : -1;
}
