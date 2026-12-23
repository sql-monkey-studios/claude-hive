#pragma once
#include "encoder.h"
#include "shared_picture.h"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

int64_t steady_us();
int64_t wall_ms();

struct Frame {
	std::vector<uint8_t> rgba;
	std::unique_ptr<PictureRead> picture; // when set, the worker fills rgba from it
	int width = 0, height = 0;
	int64_t at_us = 0; // steady clock
	int64_t wall_ms = 0; // Unix time
};

struct Segment {
	std::string path; // empty when there is no file
	int64_t at_ms = 0, dur_ms = 0, bytes = 0;
	std::string error; // empty when the file is good
};

// The one thread that encodes and writes files. It cuts the segments by its own clock, because Godot stops drawing a
// minimized window, and frames then stop coming.
class SegmentWorker {
public:
	static constexpr int64_t SEGMENT_US = 60 * 1000000LL;
	static constexpr int64_t IDLE_US = 2 * 1000000LL; // no frame for this long: the segment ends at its last frame
	static constexpr size_t MAX_QUEUE = 4;

	SegmentWorker(std::string folder, EncoderSettings settings);
	~SegmentWorker(); // finishes the current file, then joins

	std::vector<uint8_t> spare_buffer(); // a used buffer to fill, so that a frame does not cost an allocation
	bool push(Frame &&frame); // false when the queue is full
	void finish(); // no more frames; the last segment appears in take() once `finished`
	std::vector<Segment> take();

	std::atomic<bool> finished{ false };
	std::atomic<int64_t> encoded{ 0 }, cpu_us{ 0 };
	std::atomic<int64_t> unread{ 0 }; // pictures that could not be read
	std::string kind();

private:
	struct File {
		std::unique_ptr<Encoder> encoder;
		std::string path;
		int width = 0, height = 0;
		int64_t first_us = 0, last_us = 0, wall_ms = 0;
	};

	void run();
	File open(int width, int height);
	void write(File &file, const Frame &frame);
	void close(File &file);
	void discard(File &file);
	void report(Segment segment);

	const std::string folder;
	const EncoderSettings settings;
	const std::string prefix;
	int files = 0;
	bool failed = false; // after an encoder error nothing more is written; the caller decides what to do

	std::mutex mutex;
	std::condition_variable wake;
	std::deque<Frame> queue;
	std::vector<std::vector<uint8_t>> spares;
	std::vector<Segment> done;
	std::string encoder_kind = "none";
	bool quit = false;
	std::thread thread; // last: it uses everything above
};
