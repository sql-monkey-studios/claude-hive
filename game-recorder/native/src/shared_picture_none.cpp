#include "shared_picture.h"

// Windows and Linux: there is no shared picture, and the recorder reads through a pixel buffer.
std::unique_ptr<SharedPicture> make_shared_picture(const gl::Api &api, int w, int h) {
	(void)api;
	(void)w;
	(void)h;
	return nullptr;
}
