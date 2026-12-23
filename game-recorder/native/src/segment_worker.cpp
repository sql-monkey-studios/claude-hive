#include "segment_worker.h"

#include <algorithm>
#include <chrono>
#include <utility>

using namespace std::chrono;

int64_t steady_us() { return duration_cast<microseconds>(steady_clock::now().time_since_epoch()).count(); }
int64_t wall_ms() { return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count(); }

SegmentWorker::SegmentWorker(std::string p_folder, EncoderSettings p_settings) :
		folder(std::move(p_folder)), settings(p_settings), prefix("seg-" + std::to_string(::wall_ms()) + "-") {
	thread = std::thread([this] { run(); });
}

SegmentWorker::~SegmentWorker() {
	finish();
	thread.join();
}

std::vector<uint8_t> SegmentWorker::spare_buffer() {
	std::lock_guard<std::mutex> lock(mutex);
	if (spares.empty()) {
		return {};
	}
	std::vector<uint8_t> b = std::move(spares.back());
	spares.pop_back();
	return b;
}

bool SegmentWorker::push(Frame &&frame) {
	std::lock_guard<std::mutex> lock(mutex);
	if (quit || queue.size() >= MAX_QUEUE) {
		spares.push_back(std::move(frame.rgba));
		return false;
	}
	queue.push_back(std::move(frame));
	wake.notify_one();
	return true;
}

void SegmentWorker::finish() {
	std::lock_guard<std::mutex> lock(mutex);
	quit = true;
	wake.notify_one();
}

std::vector<Segment> SegmentWorker::take() {
	std::lock_guard<std::mutex> lock(mutex);
	return std::exchange(done, {});
}

std::string SegmentWorker::kind() {
	std::lock_guard<std::mutex> lock(mutex);
	return encoder_kind;
}

void SegmentWorker::report(Segment segment) {
	std::lock_guard<std::mutex> lock(mutex);
	done.push_back(std::move(segment));
}

SegmentWorker::File SegmentWorker::open(int width, int height) {
	File f;
	if (failed) {
		return f;
	}
	EncoderSettings s = settings;
	s.width = width;
	s.height = height;
	f.path = folder + "/" + prefix + std::to_string(files++) + ".mp4";
	f.width = width;
	f.height = height;
	std::string error;
	f.encoder = encoder_open(f.path, s, error);
	if (!f.encoder) {
		failed = true;
		remove_file(f.path);
		report({ "", ::wall_ms(), 0, 0, error });
		return f;
	}
	std::lock_guard<std::mutex> lock(mutex);
	encoder_kind = f.encoder->kind();
	return f;
}

void SegmentWorker::write(File &file, const Frame &frame) {
	if (!file.encoder) {
		return;
	}
	if (file.first_us == 0) {
		file.first_us = frame.at_us;
		file.wall_ms = frame.wall_ms;
	}
	if (!file.encoder->write(frame.rgba.data(), frame.at_us - file.first_us)) {
		failed = true;
		const std::string error = file.encoder->error;
		const int64_t at = file.wall_ms;
		discard(file);
		report({ "", at, 0, 0, error });
		return;
	}
	file.last_us = frame.at_us;
	encoded++;
}

void SegmentWorker::close(File &file) {
	if (!file.encoder) {
		return;
	}
	const int64_t length_us = file.last_us - file.first_us + 1000000 / settings.fps;
	Segment s{ file.path, file.wall_ms, (length_us + 500) / 1000, 0, "" };
	if (!file.encoder->close(length_us)) {
		s.error = file.encoder->error;
	}
	file.encoder.reset();
	s.bytes = std::max<int64_t>(file_size(file.path), 0);
	if (s.error.empty() && s.bytes == 0) {
		s.error = "the video file is empty";
	}
	if (!s.error.empty()) {
		remove_file(file.path);
		s.path.clear();
	}
	report(std::move(s));
	file = File();
}

void SegmentWorker::discard(File &file) {
	if (file.encoder) {
		file.encoder.reset();
		remove_file(file.path);
	}
	file = File();
}

void SegmentWorker::run() {
	encoder_thread_begin();
	File current; // has at least one frame
	File next; // opened early at a segment change, still empty
	for (;;) {
		Frame frame;
		bool have = false, last = false;
		{
			std::unique_lock<std::mutex> lock(mutex);
			const auto ready = [&] { return quit || !queue.empty(); };
			if (current.encoder) {
				const int64_t due = std::min(current.first_us + SEGMENT_US, current.last_us + IDLE_US);
				wake.wait_for(lock, microseconds(std::max<int64_t>(due - steady_us(), 0)), ready);
			} else {
				wake.wait(lock, ready);
			}
			if (!queue.empty()) {
				frame = std::move(queue.front());
				queue.pop_front();
				have = true;
			} else {
				last = quit;
			}
		}
		if (last) {
			break;
		}
		if (have && frame.picture) {
			have = frame.picture->read(frame.rgba);
			frame.picture.reset(); // before the encoder: the picture can be drawn into again
			if (!have) {
				unread++;
				std::lock_guard<std::mutex> lock(mutex);
				spares.push_back(std::move(frame.rgba));
			}
		}
		if (have) {
			const bool cut = current.encoder &&
					(frame.width != current.width || frame.height != current.height ||
							frame.at_us - current.first_us >= SEGMENT_US || frame.at_us - current.last_us >= IDLE_US);
			File old;
			if (cut) {
				std::swap(old, current);
			}
			if (!current.encoder) {
				if (next.encoder && (next.width != frame.width || next.height != frame.height)) {
					discard(next);
				}
				current = next.encoder ? std::exchange(next, File()) : open(frame.width, frame.height);
			}
			write(current, frame);
			close(old);
			std::lock_guard<std::mutex> lock(mutex);
			spares.push_back(std::move(frame.rgba));
		} else if (current.encoder) {
			const int64_t now = steady_us();
			if (now - current.last_us >= IDLE_US) {
				close(current);
			} else if (now - current.first_us >= SEGMENT_US) {
				next = open(current.width, current.height);
				close(current);
			}
		}
		cpu_us = thread_cpu_us();
	}
	close(current);
	discard(next);
	cpu_us = thread_cpu_us();
	encoder_thread_end();
	finished = true;
}
