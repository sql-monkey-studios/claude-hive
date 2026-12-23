// Media Foundation. Its DLLs are loaded by hand: Windows N has none, and a missing import would stop the whole library loading.
#include "encoder.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <codecapi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <wrl/client.h>

#include <cstdio>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

struct MediaFoundation {
	decltype(&::MFStartup) Startup = nullptr;
	decltype(&::MFShutdown) Shutdown = nullptr;
	decltype(&::MFCreateMediaType) CreateMediaType = nullptr;
	decltype(&::MFCreateSample) CreateSample = nullptr;
	decltype(&::MFCreateMemoryBuffer) CreateMemoryBuffer = nullptr;
	decltype(&::MFCreateAttributes) CreateAttributes = nullptr;
	decltype(&::MFTEnumEx) EnumTransforms = nullptr;
	decltype(&::MFCreateSinkWriterFromURL) CreateSinkWriterFromURL = nullptr;
	bool loaded = false;

	MediaFoundation() {
		HMODULE plat = LoadLibraryExW(L"mfplat.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
		HMODULE rw = LoadLibraryExW(L"mfreadwrite.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
		if (!plat || !rw) {
			return;
		}
		loaded = get(plat, "MFStartup", Startup) && get(plat, "MFShutdown", Shutdown) &&
				get(plat, "MFCreateMediaType", CreateMediaType) && get(plat, "MFCreateSample", CreateSample) &&
				get(plat, "MFCreateMemoryBuffer", CreateMemoryBuffer) && get(plat, "MFCreateAttributes", CreateAttributes) &&
				get(plat, "MFTEnumEx", EnumTransforms) && get(rw, "MFCreateSinkWriterFromURL", CreateSinkWriterFromURL);
	}
	template <class F>
	static bool get(HMODULE dll, const char *name, F &out) {
		out = reinterpret_cast<F>(reinterpret_cast<void *>(GetProcAddress(dll, name)));
		return out != nullptr;
	}
};

const MediaFoundation &mf() {
	static const MediaFoundation m;
	return m;
}

std::wstring wide(const std::string &s) {
	const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
	std::wstring w(n, L'\0');
	MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n);
	return w;
}

std::string failure(const char *what, HRESULT hr) {
	char text[160];
	snprintf(text, sizeof(text), "%s failed (0x%08lx)", what, (unsigned long)hr);
	return text;
}

int64_t filetime_us(const FILETIME &t) { return (((int64_t)t.dwHighDateTime << 32) | t.dwLowDateTime) / 10; }

} // namespace

#define TRY(what, call)                  \
	do {                                 \
		const HRESULT hr_ = (call);      \
		if (FAILED(hr_)) {               \
			error = failure(what, hr_);  \
			return false;                \
		}                                \
	} while (0)

class WindowsEncoder : public Encoder {
	ComPtr<IMFSinkWriter> writer;
	DWORD stream = 0;
	EncoderSettings s;
	std::string used = "unknown";
	bool started = false;
	const HRESULT startup; // MFShutdown only undoes a startup that succeeded

	bool video_type(ComPtr<IMFMediaType> &type, const GUID &subtype) {
		TRY("MFCreateMediaType", mf().CreateMediaType(&type));
		TRY("media type", type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
		TRY("media type", type->SetGUID(MF_MT_SUBTYPE, subtype));
		TRY("frame size", MFSetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, s.width, s.height));
		TRY("frame rate", MFSetAttributeRatio(type.Get(), MF_MT_FRAME_RATE, s.fps, 1));
		TRY("pixel shape", MFSetAttributeRatio(type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1));
		TRY("interlacing", type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
		TRY("colours", type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709));
		TRY("colours", type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709));
		TRY("colours", type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709));
		TRY("colours", type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235));
		return true;
	}

	void find_kind() {
		ComPtr<IMFSinkWriterEx> ex;
		if (FAILED(writer.As(&ex))) {
			return;
		}
		for (DWORD i = 0; i < 8; i++) {
			GUID category{};
			ComPtr<IMFTransform> transform;
			if (FAILED(ex->GetTransformForStream(stream, i, &category, &transform))) {
				return;
			}
			if (category != MFT_CATEGORY_VIDEO_ENCODER) {
				continue;
			}
			ComPtr<IMFAttributes> a;
			UINT32 length = 0;
			const bool hw = SUCCEEDED(transform->GetAttributes(&a)) && a &&
					SUCCEEDED(a->GetStringLength(MFT_ENUM_HARDWARE_URL_Attribute, &length));
			used = hw ? "hardware" : "software";
			return;
		}
	}

	void to_nv12(const uint8_t *rgba, uint8_t *out) const {
		// BT.709, 16 to 235, in 8-bit fixed point.
		const int w = s.width, h = s.height;
		uint8_t *luma = out;
		uint8_t *chroma = out + (size_t)w * h;
		for (int y = 0; y < h; y += 2) {
			const uint8_t *r0 = rgba + (size_t)y * w * 4;
			const uint8_t *r1 = r0 + (size_t)w * 4;
			uint8_t *y0 = luma + (size_t)y * w;
			uint8_t *y1 = y0 + w;
			uint8_t *uv = chroma + (size_t)(y / 2) * w;
			for (int x = 0; x < w; x += 2) {
				int r = 0, g = 0, b = 0;
				const uint8_t *p[4] = { r0 + x * 4, r0 + x * 4 + 4, r1 + x * 4, r1 + x * 4 + 4 };
				uint8_t *o[4] = { y0 + x, y0 + x + 1, y1 + x, y1 + x + 1 };
				for (int k = 0; k < 4; k++) {
					const int R = p[k][0], G = p[k][1], B = p[k][2];
					*o[k] = (uint8_t)(16 + ((47 * R + 157 * G + 16 * B + 128) >> 8));
					r += R;
					g += G;
					b += B;
				}
				uv[x] = (uint8_t)((131072 + 512 - 26 * r - 86 * g + 112 * b) >> 10);
				uv[x + 1] = (uint8_t)((131072 + 512 + 112 * r - 102 * g - 10 * b) >> 10);
			}
		}
	}

public:
	WindowsEncoder() :
			startup(mf().Startup(MF_VERSION, MFSTARTUP_LITE)) {}
	~WindowsEncoder() override {
		writer.Reset();
		if (SUCCEEDED(startup)) {
			mf().Shutdown();
		}
	}

	bool open(const std::string &path, const EncoderSettings &settings) {
		s = settings;
		TRY("MFStartup", startup);
		ComPtr<IMFAttributes> options;
		TRY("MFCreateAttributes", mf().CreateAttributes(&options, 4));
		TRY("options", options->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, s.hardware ? TRUE : FALSE));
		TRY("options", options->SetGUID(MF_TRANSCODE_CONTAINERTYPE, MFTranscodeContainerType_MPEG4));
		TRY("opening the video file", mf().CreateSinkWriterFromURL(wide(path).c_str(), nullptr, options.Get(), &writer));

		ComPtr<IMFMediaType> out, in;
		if (!video_type(out, MFVideoFormat_H264) || !video_type(in, MFVideoFormat_NV12)) {
			return false;
		}
		TRY("bit rate", out->SetUINT32(MF_MT_AVG_BITRATE, s.kbps * 1000));
		TRY("profile", out->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Main));
		TRY("key frames", out->SetUINT32(MF_MT_MAX_KEYFRAME_SPACING, s.fps * 2));
		TRY("the H.264 stream", writer->AddStream(out.Get(), &stream));

		TRY("picture layout", in->SetUINT32(MF_MT_DEFAULT_STRIDE, s.width));
		TRY("picture layout", in->SetUINT32(MF_MT_FIXED_SIZE_SAMPLES, TRUE));
		TRY("picture layout", in->SetUINT32(MF_MT_SAMPLE_SIZE, s.width * s.height * 3 / 2));
		// A key frame every 2 s and no reordered frames. An encoder that refuses these still gets the output type's settings.
		ComPtr<IMFAttributes> tuning;
		TRY("MFCreateAttributes", mf().CreateAttributes(&tuning, 2));
		tuning->SetUINT32(CODECAPI_AVEncMPVGOPSize, s.fps * 2);
		tuning->SetUINT32(CODECAPI_AVEncMPVDefaultBPictureCount, 0);
		if (FAILED(writer->SetInputMediaType(stream, in.Get(), tuning.Get()))) {
			TRY("the encoder's input", writer->SetInputMediaType(stream, in.Get(), nullptr));
		}
		TRY("starting the encoder", writer->BeginWriting());
		started = true;
		find_kind();
		return true;
	}

	bool write(const uint8_t *rgba, int64_t at_us) override {
		const DWORD size = (DWORD)(s.width * s.height * 3 / 2);
		ComPtr<IMFMediaBuffer> buffer;
		ComPtr<IMFSample> sample;
		TRY("a picture buffer", mf().CreateMemoryBuffer(size, &buffer));
		BYTE *data = nullptr;
		TRY("a picture buffer", buffer->Lock(&data, nullptr, nullptr));
		to_nv12(rgba, data);
		buffer->Unlock();
		TRY("a picture buffer", buffer->SetCurrentLength(size));
		TRY("a sample", mf().CreateSample(&sample));
		TRY("a sample", sample->AddBuffer(buffer.Get()));
		TRY("a sample", sample->SetSampleTime(at_us * 10));
		TRY("a sample", sample->SetSampleDuration(10000000LL / s.fps));
		// Blocks when the encoder is behind; the queue then fills up and frames are dropped, not piled up in memory.
		TRY("encoding a frame", writer->WriteSample(stream, sample.Get()));
		return true;
	}

	bool close(int64_t) override {
		if (!started) {
			error = "the encoder never started";
			return false;
		}
		TRY("finishing the video file", writer->Finalize());
		writer.Reset(); // lets go of the file
		return true;
	}

	std::string kind() const override { return used; }
};

bool encoder_available(std::string &why) {
	if (!mf().loaded) {
		why = "Media Foundation is not installed";
		return false;
	}
	MFT_REGISTER_TYPE_INFO h264 = { MFMediaType_Video, MFVideoFormat_H264 };
	IMFActivate **found = nullptr;
	UINT32 count = 0;
	const HRESULT hr = mf().EnumTransforms(MFT_CATEGORY_VIDEO_ENCODER,
			MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, nullptr, &h264, &found, &count);
	for (UINT32 i = 0; SUCCEEDED(hr) && i < count; i++) {
		found[i]->Release();
	}
	CoTaskMemFree(found);
	if (FAILED(hr) || count == 0) {
		why = "this Windows has no H.264 encoder";
		return false;
	}
	return true;
}
bool encoder_hardware_by_default() { return false; }

std::unique_ptr<Encoder> encoder_open(const std::string &path, const EncoderSettings &settings, std::string &error) {
	auto e = std::make_unique<WindowsEncoder>();
	if (!e->open(path, settings)) {
		error = e->error;
		return nullptr;
	}
	return e;
}

void encoder_thread_begin() {
	CoInitializeEx(nullptr, COINIT_MULTITHREADED);
	SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL); // the game comes first
}
void encoder_thread_end() { CoUninitialize(); }

int64_t thread_cpu_us() {
	FILETIME made, ended, kernel, user;
	return GetThreadTimes(GetCurrentThread(), &made, &ended, &kernel, &user) ? filetime_us(kernel) + filetime_us(user) : 0;
}
int64_t process_cpu_us() {
	FILETIME made, ended, kernel, user;
	return GetProcessTimes(GetCurrentProcess(), &made, &ended, &kernel, &user) ? filetime_us(kernel) + filetime_us(user) : 0;
}
void remove_file(const std::string &path) { DeleteFileW(wide(path).c_str()); }
int64_t file_size(const std::string &path) {
	WIN32_FILE_ATTRIBUTE_DATA d{};
	if (!GetFileAttributesExW(wide(path).c_str(), GetFileExInfoStandard, &d)) {
		return -1;
	}
	return ((int64_t)d.nFileSizeHigh << 32) | d.nFileSizeLow;
}
