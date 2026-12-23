#include "shared_picture.h"

#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>

#include <dlfcn.h>

#include <atomic>

namespace {

// EGL 1.4 and EGL_ANGLE_iosurface_client_buffer, declared here as gl_api.h declares OpenGL.
enum : int {
	EGL_ALPHA_SIZE_ = 0x3021,
	EGL_BLUE_SIZE_ = 0x3022,
	EGL_GREEN_SIZE_ = 0x3023,
	EGL_RED_SIZE_ = 0x3024,
	EGL_SURFACE_TYPE_ = 0x3033,
	EGL_NONE_ = 0x3038,
	EGL_BIND_TO_TEXTURE_RGBA_ = 0x303A,
	EGL_HEIGHT_ = 0x3056,
	EGL_WIDTH_ = 0x3057,
	EGL_TEXTURE_RGBA_ = 0x305E,
	EGL_TEXTURE_2D_ = 0x305F,
	EGL_TEXTURE_FORMAT_ = 0x3080,
	EGL_TEXTURE_TARGET_ = 0x3081,
	EGL_BACK_BUFFER_ = 0x3084,
	EGL_PBUFFER_BIT_ = 0x0001,
	EGL_IOSURFACE_ANGLE_ = 0x3454,
	EGL_IOSURFACE_PLANE_ANGLE_ = 0x345A,
	EGL_TEXTURE_TYPE_ANGLE_ = 0x345C,
	EGL_TEXTURE_INTERNAL_FORMAT_ANGLE_ = 0x345D,
	EGL_BIND_TO_TEXTURE_TARGET_ANGLE_ = 0x348D,
	GL_BGRA_EXT_ = 0x80E1,
};

struct Egl {
	void *(*GetCurrentDisplay)();
	unsigned int (*ChooseConfig)(void *, const int *, void **, int, int *);
	unsigned int (*GetConfigAttrib)(void *, void *, int, int *);
	void *(*CreatePbufferFromClientBuffer)(void *, unsigned int, void *, void *, const int *);
	unsigned int (*BindTexImage)(void *, void *, int);
	unsigned int (*ReleaseTexImage)(void *, void *, int);
	unsigned int (*DestroySurface)(void *, void *);
};

// Through the one function of its built-in ANGLE that Godot exports, as gl_api.cpp does.
bool load(Egl &egl) {
	using Find = void *(*)(const char *);
	const Find find = reinterpret_cast<Find>(dlsym(RTLD_DEFAULT, "eglGetProcAddress"));
	if (!find) {
		return false;
	}
#define GET(n) ((egl.n = reinterpret_cast<decltype(egl.n)>(find("egl" #n))) != nullptr)
	return GET(GetCurrentDisplay) && GET(ChooseConfig) && GET(GetConfigAttrib) && GET(CreatePbufferFromClientBuffer) &&
			GET(BindTexImage) && GET(ReleaseTexImage) && GET(DestroySurface);
#undef GET
}

class SurfaceRead : public PictureRead {
	const IOSurfaceRef surface;
	const int width, height;
	const std::shared_ptr<std::atomic<bool>> busy;

public:
	SurfaceRead(IOSurfaceRef p_surface, int w, int h, std::shared_ptr<std::atomic<bool>> p_busy) :
			surface(p_surface), width(w), height(h), busy(std::move(p_busy)) {
		CFRetain(surface);
		*busy = true;
	}
	~SurfaceRead() override {
		CFRelease(surface);
		*busy = false;
	}

	bool read(std::vector<uint8_t> &rgba) override {
		if (IOSurfaceLock(surface, kIOSurfaceLockReadOnly, nullptr) != 0) {
			return false;
		}
		rgba.resize((size_t)width * height * 4);
		const uint8_t *from = (const uint8_t *)IOSurfaceGetBaseAddress(surface);
		const size_t stride = IOSurfaceGetBytesPerRow(surface);
		for (int y = 0; y < height; y++) {
			const uint32_t *in = (const uint32_t *)(from + y * stride);
			uint32_t *out = (uint32_t *)(rgba.data() + (size_t)y * width * 4);
			for (int x = 0; x < width; x++) { // BGRA to RGBA: red and blue change places
				const uint32_t v = in[x];
				out[x] = (v & 0xff00ff00u) | ((v & 0xffu) << 16) | ((v >> 16) & 0xffu);
			}
		}
		IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, nullptr);
		return true;
	}
};

class SurfacePicture : public SharedPicture {
	Egl egl{};
	void *display = nullptr;
	void *pbuffer = nullptr;
	gl::Uint texture = 0;
	IOSurfaceRef surface = nullptr;
	const std::shared_ptr<std::atomic<bool>> reading = std::make_shared<std::atomic<bool>>(false);

public:
	~SurfacePicture() override {
		if (surface) {
			CFRelease(surface);
		}
	}

	bool open(const gl::Api &api, int w, int h) {
		if (!load(egl) || !(display = egl.GetCurrentDisplay())) {
			return false;
		}
		const int wanted[] = { EGL_SURFACE_TYPE_, EGL_PBUFFER_BIT_, EGL_RED_SIZE_, 8, EGL_GREEN_SIZE_, 8, EGL_BLUE_SIZE_, 8,
			EGL_ALPHA_SIZE_, 8, EGL_BIND_TO_TEXTURE_RGBA_, 1, EGL_NONE_ };
		void *config = nullptr;
		int configs = 0, target = 0;
		if (!egl.ChooseConfig(display, wanted, &config, 1, &configs) || configs < 1 ||
				!egl.GetConfigAttrib(display, config, EGL_BIND_TO_TEXTURE_TARGET_ANGLE_, &target) || target != EGL_TEXTURE_2D_) {
			return false;
		}
		surface = IOSurfaceCreate((__bridge CFDictionaryRef) @{
			(__bridge NSString *)kIOSurfaceWidth : @(w),
			(__bridge NSString *)kIOSurfaceHeight : @(h),
			(__bridge NSString *)kIOSurfaceBytesPerElement : @4,
			(__bridge NSString *)kIOSurfacePixelFormat : @(kCVPixelFormatType_32BGRA),
		});
		if (!surface) {
			return false;
		}
		const int attributes[] = { EGL_WIDTH_, w, EGL_HEIGHT_, h, EGL_IOSURFACE_PLANE_ANGLE_, 0, EGL_TEXTURE_TARGET_, EGL_TEXTURE_2D_,
			EGL_TEXTURE_INTERNAL_FORMAT_ANGLE_, GL_BGRA_EXT_, EGL_TEXTURE_FORMAT_, EGL_TEXTURE_RGBA_, EGL_TEXTURE_TYPE_ANGLE_,
			(int)gl::UNSIGNED_BYTE, EGL_NONE_ };
		pbuffer = egl.CreatePbufferFromClientBuffer(display, EGL_IOSURFACE_ANGLE_, (void *)surface, config, attributes);
		if (!pbuffer) {
			return false;
		}
		api.GenTextures(1, &texture);
		api.BindTexture(gl::TEXTURE_2D, texture);
		if (!egl.BindTexImage(display, pbuffer, EGL_BACK_BUFFER_)) { // bound until free_gl()
			return false;
		}
		api.GenFramebuffers(1, &framebuffer);
		api.BindFramebuffer(gl::DRAW_FRAMEBUFFER, framebuffer);
		api.FramebufferTexture2D(gl::DRAW_FRAMEBUFFER, gl::COLOR_ATTACHMENT0, gl::TEXTURE_2D, texture, 0);
		if (api.CheckFramebufferStatus(gl::DRAW_FRAMEBUFFER) != gl::FRAMEBUFFER_COMPLETE) {
			return false;
		}
		width = w;
		height = h;
		return true;
	}

	bool busy() const override { return *reading; }

	std::unique_ptr<PictureRead> hand_over() override {
		return std::make_unique<SurfaceRead>(surface, width, height, reading);
	}

	void free_gl(const gl::Api &api) override {
		if (framebuffer) {
			api.DeleteFramebuffers(1, &framebuffer);
			framebuffer = 0;
		}
		if (pbuffer) {
			egl.ReleaseTexImage(display, pbuffer, EGL_BACK_BUFFER_);
			egl.DestroySurface(display, pbuffer);
			pbuffer = nullptr;
		}
		if (texture) {
			api.DeleteTextures(1, &texture);
			texture = 0;
		}
	}
};

} // namespace

std::unique_ptr<SharedPicture> make_shared_picture(const gl::Api &api, int w, int h) {
	auto picture = std::make_unique<SurfacePicture>();
	if (!picture->open(api, w, h)) {
		picture->free_gl(api);
		return nullptr;
	}
	return picture;
}
