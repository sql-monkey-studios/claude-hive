// Linux: the library exists so that Godot finds one, and says that recording is not available.
#include "encoder.h"

bool encoder_available(std::string &why) {
	why = "recording is not supported on this system";
	return false;
}
bool encoder_hardware_by_default() { return false; }
std::unique_ptr<Encoder> encoder_open(const std::string &, const EncoderSettings &, std::string &error) {
	encoder_available(error);
	return nullptr;
}
void encoder_thread_begin() {}
void encoder_thread_end() {}
int64_t thread_cpu_us() { return 0; }
int64_t process_cpu_us() { return 0; }
void remove_file(const std::string &) {}
int64_t file_size(const std::string &) { return -1; }
