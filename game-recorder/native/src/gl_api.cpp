#include "gl_api.h"

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#elif defined(__APPLE__)
#include <dlfcn.h>
#endif

namespace gl {

#if defined(_WIN32) || defined(__APPLE__)
using Find = void *(*)(const char *);

template <class F>
static bool get(Find find, const char *name, F &out, std::string &why) {
	out = reinterpret_cast<F>(find(name));
	if (!out) {
		why = std::string("the graphics driver has no ") + name;
	}
	return out != nullptr;
}

static bool get_all(Find find, Api &a, std::string &why) {
#define GET(n) get(find, "gl" #n, a.n, why)
	return GET(GetString) && GET(GetIntegerv) && GET(PixelStorei) && GET(GenTextures) && GET(DeleteTextures) &&
			GET(BindTexture) && GET(TexImage2D) && GET(ReadPixels) && GET(IsEnabled) && GET(Enable) && GET(Disable) &&
			GET(GenFramebuffers) && GET(DeleteFramebuffers) && GET(BindFramebuffer) && GET(FramebufferTexture2D) &&
			GET(CheckFramebufferStatus) && GET(BlitFramebuffer) && GET(GenBuffers) && GET(DeleteBuffers) && GET(BindBuffer) &&
			GET(BufferData) && GET(MapBufferRange) && GET(UnmapBuffer) && GET(FenceSync) && GET(ClientWaitSync) &&
			GET(DeleteSync);
#undef GET
}
#endif

#if defined(_WIN32)
static HMODULE opengl32 = nullptr;
using WglGetProcAddress = PROC(WINAPI *)(LPCSTR);
static WglGetProcAddress wgl_get = nullptr;

static void *find_wgl(const char *name) {
	// Functions newer than OpenGL 1.1 come from the driver; the old ones only from opengl32.dll.
	const intptr_t p = reinterpret_cast<intptr_t>(wgl_get(name));
	if (p > 3 || p < -1) {
		return reinterpret_cast<void *>(p);
	}
	return reinterpret_cast<void *>(GetProcAddress(opengl32, name));
}
#elif defined(__APPLE__)
static void *framework = nullptr;
static Find egl_get = nullptr;
static void *find_framework(const char *name) { return dlsym(framework, name); }
#endif

bool load(Api &api, const std::string &driver, const std::string &version, std::string &why) {
	api = Api();
#if defined(_WIN32) || defined(__APPLE__)
	const bool says_angle = version.find("ANGLE") != std::string::npos;
	const bool says_es = version.find("OpenGL ES") != std::string::npos;
	Find find = nullptr;
#if defined(__APPLE__)
	if (driver == "opengl3_angle" && says_angle) {
		// Godot has ANGLE built in and exports this one function.
		egl_get = reinterpret_cast<Find>(dlsym(RTLD_DEFAULT, "eglGetProcAddress"));
		if (egl_get && get(egl_get, "eglGetCurrentContext", api.current_context, why)) {
			find = egl_get;
		}
	} else if (driver == "opengl3" && !version.empty() && !says_angle && !says_es) {
		framework = dlopen("/System/Library/Frameworks/OpenGL.framework/OpenGL", RTLD_LAZY | RTLD_LOCAL);
		if (framework && get(find_framework, "CGLGetCurrentContext", api.current_context, why)) {
			find = find_framework;
		}
	}
#else
	// ANGLE on Windows is not supported: Godot's release build there does not export a way to reach it.
	if (driver == "opengl3" && !version.empty() && !says_angle && !says_es) {
		opengl32 = GetModuleHandleW(L"opengl32.dll");
		if (opengl32) {
			wgl_get = reinterpret_cast<WglGetProcAddress>(reinterpret_cast<void *>(GetProcAddress(opengl32, "wglGetProcAddress")));
			api.current_context = reinterpret_cast<void *(*)()>(reinterpret_cast<void *>(GetProcAddress(opengl32, "wglGetCurrentContext")));
			if (wgl_get && api.current_context) {
				find = find_wgl;
			}
		}
	}
#endif
	if (!find) {
		why = "not a graphics driver the recorder knows: " + driver + ", " + version;
		return false;
	}
	if (!api.current_context()) {
		why = "no OpenGL context on this thread";
		return false;
	}
	if (!get_all(find, api, why)) {
		return false;
	}
	const unsigned char *real = api.GetString(VERSION);
	if (!real || version != reinterpret_cast<const char *>(real)) {
		why = "the OpenGL context is not the game's";
		return false;
	}
	return true;
#else
	(void)driver;
	(void)version;
	why = "recording is not supported on this system";
	return false;
#endif
}

} // namespace gl
