#pragma once
#include "gl_api.h"
#include "segment_worker.h"

#include <godot_cpp/classes/ref_counted.hpp>
#include <godot_cpp/variant/array.hpp>
#include <godot_cpp/variant/dictionary.hpp>

// Copies the game's picture without waiting for the graphics card and writes it as short H.264 MP4 files. All calls come from the
// main thread, capture() and poll() on RenderingServer.frame_post_draw. When recording happens is the caller's decision.
class CallRecorderNative : public godot::RefCounted {
	GDCLASS(CallRecorderNative, godot::RefCounted)

public:
	~CallRecorderNative() override;

	// False, with stats().reason set, when recording is not available or there is any doubt about the driver. The recorded
	// picture fits inside w x h with its shape kept. A start right after a stop waits for the last file to be finished.
	bool start(const godot::String &folder, int w, int h, int fps, int kbps);
	// One frame, from RenderingServer.texture_get_native_handle(RenderingServer.viewport_get_texture(viewport_rid)).
	void capture(int64_t texture_handle, int src_w, int src_h);
	// Call every frame while recording, and after stop() until stats().finished. Finished segments, each once:
	// {path, at (Unix ms), dur (ms), bytes, error}. With an error, path is "" and there is no file.
	godot::Array poll();
	// Never waits: the last segment comes from poll().
	void stop();
	godot::Dictionary stats() const;

protected:
	static void _bind_methods();

private:
	struct Slot {
		gl::Uint buffer = 0;
		size_t size = 0;
		gl::Sync fence = nullptr;
		int width = 0, height = 0;
		int64_t at_us = 0, wall_ms = 0;
	};

	bool refuse(const std::string &why);
	bool context_is_ours() const;
	bool make_target(int w, int h);
	bool settle_size(int src_w, int src_h, int64_t now);
	void collect();
	void free_gl();

	gl::Api api{};
	void *context = nullptr;
	gl::Uint source_fbo = 0, target_fbo = 0, target = 0;
	Slot slots[3];
	std::deque<int> in_flight;
	int box_w = 0, box_h = 0, out_w = 0, out_h = 0;
	int wanted_w = 0, wanted_h = 0;
	int64_t wanted_since = 0;
	int64_t checked_texture = 0;
	bool running = false;
	std::string reason;
	int64_t captured = 0, dropped = 0, main_us = 0, main_worst_us = 0;
	std::unique_ptr<SegmentWorker> worker;
};
