#pragma once
#include <cstddef>
#include <cstdint>
#include <string>

// The few OpenGL functions the recorder needs, taken from the driver the game is really running on. Declared here, not with a
// system header, because the desktop, ANGLE and Windows headers differ. x86_64 and arm64 have one calling convention.
namespace gl {

using Enum = unsigned int;
using Uint = unsigned int;
using Int = int;
using Bool = unsigned char;
using Sync = void *;

enum : Enum {
	NO_ERROR_ = 0,
	COLOR_BUFFER_BIT = 0x4000,
	SCISSOR_TEST = 0x0C11,
	PACK_ROW_LENGTH = 0x0D02,
	PACK_SKIP_ROWS = 0x0D03,
	PACK_SKIP_PIXELS = 0x0D04,
	PACK_ALIGNMENT = 0x0D05,
	TEXTURE_2D = 0x0DE1,
	UNSIGNED_BYTE = 0x1401,
	RGBA = 0x1908,
	VERSION = 0x1F02,
	LINEAR = 0x2601,
	RGBA8 = 0x8058,
	TEXTURE_BINDING_2D = 0x8069,
	STREAM_READ = 0x88E1,
	PIXEL_PACK_BUFFER = 0x88EB,
	PIXEL_UNPACK_BUFFER = 0x88EC,
	PIXEL_PACK_BUFFER_BINDING = 0x88ED,
	PIXEL_UNPACK_BUFFER_BINDING = 0x88EF,
	DRAW_FRAMEBUFFER_BINDING = 0x8CA6,
	READ_FRAMEBUFFER = 0x8CA8,
	DRAW_FRAMEBUFFER = 0x8CA9,
	READ_FRAMEBUFFER_BINDING = 0x8CAA,
	FRAMEBUFFER_COMPLETE = 0x8CD5,
	COLOR_ATTACHMENT0 = 0x8CE0,
	SYNC_GPU_COMMANDS_COMPLETE = 0x9117,
	ALREADY_SIGNALED = 0x911A,
	CONDITION_SATISFIED = 0x911C,
	WAIT_FAILED = 0x911D,
	MAP_READ_BIT = 0x0001,
	// Timer queries, core in OpenGL 3.3.
	QUERY_COUNTER_BITS = 0x8864,
	CURRENT_QUERY = 0x8865,
	QUERY_RESULT = 0x8866,
	QUERY_RESULT_AVAILABLE = 0x8867,
	TIME_ELAPSED = 0x88BF,
};

struct Api {
	const unsigned char *(*GetString)(Enum);
	void (*GetIntegerv)(Enum, Int *);
	void (*PixelStorei)(Enum, Int);
	void (*GenTextures)(Int, Uint *);
	void (*DeleteTextures)(Int, const Uint *);
	void (*BindTexture)(Enum, Uint);
	void (*TexImage2D)(Enum, Int, Int, Int, Int, Int, Enum, Enum, const void *);
	void (*ReadPixels)(Int, Int, Int, Int, Enum, Enum, void *);
	Bool (*IsEnabled)(Enum);
	void (*Enable)(Enum);
	void (*Disable)(Enum);
	void (*GenFramebuffers)(Int, Uint *);
	void (*DeleteFramebuffers)(Int, const Uint *);
	void (*BindFramebuffer)(Enum, Uint);
	void (*FramebufferTexture2D)(Enum, Enum, Enum, Uint, Int);
	Enum (*CheckFramebufferStatus)(Enum);
	void (*BlitFramebuffer)(Int, Int, Int, Int, Int, Int, Int, Int, unsigned int, Enum);
	void (*GenBuffers)(Int, Uint *);
	void (*DeleteBuffers)(Int, const Uint *);
	void (*BindBuffer)(Enum, Uint);
	void (*BufferData)(Enum, ptrdiff_t, const void *, Enum);
	void *(*MapBufferRange)(Enum, ptrdiff_t, ptrdiff_t, unsigned int);
	Bool (*UnmapBuffer)(Enum);
	Sync (*FenceSync)(Enum, unsigned int);
	Enum (*ClientWaitSync)(Sync, unsigned int, uint64_t);
	void (*DeleteSync)(Sync);

	// Optional: all set when has_timer, otherwise the GPU copy is simply not timed.
	void (*GenQueries)(Int, Uint *);
	void (*DeleteQueries)(Int, const Uint *);
	void (*BeginQuery)(Enum, Uint);
	void (*EndQuery)(Enum);
	void (*GetQueryiv)(Enum, Enum, Int *);
	void (*GetQueryObjectuiv)(Uint, Enum, Uint *);
	void (*GetQueryObjectui64v)(Uint, Enum, uint64_t *);
	bool has_timer;

	void *(*current_context)(); // null when this thread has no context
};

// `driver` and `version` are what the running game reports, not the project setting. The wrong library crashes the game, so
// this answers false, with a reason, unless both agree on the driver, a context is current on this thread, that context
// reports the same version, and every function is found. The timer query is the exception: without it has_timer is false.
bool load(Api &api, const std::string &driver, const std::string &version, std::string &why);

} // namespace gl
