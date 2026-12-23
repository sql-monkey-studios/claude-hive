#pragma once
#include "gl_api.h"

#include <memory>
#include <vector>

// A small picture that the graphics card draws into and that any thread can then read, with no copy asked of OpenGL: on macOS
// an IOSurface bound to a texture through ANGLE's EGL_ANGLE_iosurface_client_buffer. It exists because, on an AMD card under
// ANGLE, mapping a pixel buffer makes the calling thread wait for everything the card has queued (#659). Elsewhere it is
// always refused.

// One reading of a picture, to be taken to another thread. The picture is busy, and must not be drawn into, for as long as this
// lives. It keeps the memory alive after the picture is gone, and never calls OpenGL or EGL.
class PictureRead {
public:
	virtual ~PictureRead() = default;
	// Waits until the graphics card has let go of the memory, then copies it as RGBA rows in ReadPixels' order. False: the
	// memory could not be locked, and there is no picture.
	virtual bool read(std::vector<uint8_t> &rgba) = 0;
};

class SharedPicture {
public:
	int width = 0, height = 0;
	gl::Uint framebuffer = 0; // draw into this one

	// Gives up the memory only: the OpenGL and EGL objects go in free_gl(), or with the window when there is no context left.
	virtual ~SharedPicture() = default;
	virtual bool busy() const = 0; // a PictureRead of it is alive
	virtual std::unique_ptr<PictureRead> hand_over() = 0;
	virtual void free_gl(const gl::Api &api) = 0; // needs the game's context on this thread
};

// Null when any step of it is refused. Needs the game's context on this thread, and changes the bindings of the 2D texture and
// the draw framebuffer.
std::unique_ptr<SharedPicture> make_shared_picture(const gl::Api &api, int w, int h);
