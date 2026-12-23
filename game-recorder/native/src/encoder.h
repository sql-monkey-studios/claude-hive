#pragma once
#include <cstdint>
#include <memory>
#include <string>

// One H.264 MP4 file, written by the system's own encoder. Used only from the worker thread, except encoder_available().
// Pictures are RGBA, top row first, tightly packed. Times are microseconds from the file's first frame.
class Encoder {
public:
	virtual ~Encoder() = default; // without close(): the file is abandoned
	virtual bool write(const uint8_t *rgba, int64_t at_us) = 0;
	virtual bool close(int64_t end_us) = 0;
	virtual std::string kind() const = 0; // which encoder is in use, for the bench
	std::string error;
};

struct EncoderSettings {
	int width = 0, height = 0, fps = 15, kbps = 500;
	bool hardware = false;
};

bool encoder_available(std::string &why);
bool encoder_hardware_by_default();
// Null on failure, with the reason in `error`.
std::unique_ptr<Encoder> encoder_open(const std::string &path, const EncoderSettings &settings, std::string &error);

// Called on the worker thread around all encoder use.
void encoder_thread_begin();
void encoder_thread_end();

int64_t thread_cpu_us();
int64_t process_cpu_us();
void remove_file(const std::string &path);
int64_t file_size(const std::string &path); // -1 when missing
