#include "call_recorder_native.h"

#include <godot_cpp/classes/dir_access.hpp>
#include <godot_cpp/classes/display_server.hpp>
#include <godot_cpp/classes/os.hpp>
#include <godot_cpp/classes/project_settings.hpp>
#include <godot_cpp/classes/rendering_server.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/godot.hpp>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <thread>

using namespace godot;

static constexpr int64_t RESIZE_SETTLE_US = 500000; // while a window is dragged to a new size, nothing is captured

static std::string text(const String &s) { return std::string(s.utf8().get_data()); }
static String text(const std::string &s) { return String::utf8(s.c_str(), (int64_t)s.size()); }

static Dictionary described(const Segment &s) {
	Dictionary d;
	d["path"] = text(s.path);
	d["at"] = s.at_ms;
	d["dur"] = s.dur_ms;
	d["bytes"] = s.bytes;
	d["error"] = text(s.error);
	return d;
}

// The bound objects and pixel settings a block changes, put back at its end.
class KeepGlState {
	const gl::Api &g;
	gl::Int read = 0, draw = 0, pack = 0, unpack = 0, texture = 0;
	gl::Int alignment = 4, row = 0, skip_rows = 0, skip_pixels = 0;
	bool scissor = false;

public:
	explicit KeepGlState(const gl::Api &api) :
			g(api) {
		g.GetIntegerv(gl::READ_FRAMEBUFFER_BINDING, &read);
		g.GetIntegerv(gl::DRAW_FRAMEBUFFER_BINDING, &draw);
		g.GetIntegerv(gl::PIXEL_PACK_BUFFER_BINDING, &pack);
		g.GetIntegerv(gl::PIXEL_UNPACK_BUFFER_BINDING, &unpack);
		g.GetIntegerv(gl::TEXTURE_BINDING_2D, &texture);
		g.GetIntegerv(gl::PACK_ALIGNMENT, &alignment);
		g.GetIntegerv(gl::PACK_ROW_LENGTH, &row);
		g.GetIntegerv(gl::PACK_SKIP_ROWS, &skip_rows);
		g.GetIntegerv(gl::PACK_SKIP_PIXELS, &skip_pixels);
		scissor = g.IsEnabled(gl::SCISSOR_TEST);
	}
	~KeepGlState() {
		g.BindFramebuffer(gl::READ_FRAMEBUFFER, read);
		g.BindFramebuffer(gl::DRAW_FRAMEBUFFER, draw);
		g.BindBuffer(gl::PIXEL_PACK_BUFFER, pack);
		g.BindBuffer(gl::PIXEL_UNPACK_BUFFER, unpack);
		g.BindTexture(gl::TEXTURE_2D, texture);
		g.PixelStorei(gl::PACK_ALIGNMENT, alignment);
		g.PixelStorei(gl::PACK_ROW_LENGTH, row);
		g.PixelStorei(gl::PACK_SKIP_ROWS, skip_rows);
		g.PixelStorei(gl::PACK_SKIP_PIXELS, skip_pixels);
		if (scissor) {
			g.Enable(gl::SCISSOR_TEST);
		} else {
			g.Disable(gl::SCISSOR_TEST);
		}
	}
	KeepGlState(const KeepGlState &) = delete;
	KeepGlState &operator=(const KeepGlState &) = delete;
};

CallRecorderNative::~CallRecorderNative() {
	stop();
}

bool CallRecorderNative::refuse(const std::string &why) {
	reason = why;
	return false;
}

bool CallRecorderNative::context_is_ours() const {
	return context && api.current_context() == context;
}

bool CallRecorderNative::start(const String &folder, int w, int h, int fps, int kbps) {
	if (running) {
		return refuse("already recording");
	}
	if (w < 2 || h < 2 || w > 4096 || h > 4096 || fps < 1 || fps > 60 || kbps < 1 || kbps > 100000) {
		return refuse("bad size, frame rate or bit rate");
	}
	RenderingServer *rs = RenderingServer::get_singleton();
	if (!rs || DisplayServer::get_singleton()->get_name() == "headless") {
		return refuse("the game has no window");
	}
	if (text(rs->get_current_rendering_method()) != "gl_compatibility") {
		return refuse("the game does not use the Compatibility renderer");
	}
	if (!rs->is_on_render_thread()) {
		return refuse("the game draws on another thread");
	}
	std::string why;
	if (!encoder_available(why)) {
		return refuse(why);
	}
	const String path = ProjectSettings::get_singleton()->globalize_path(folder);
	if (path.is_empty() || DirAccess::make_dir_recursive_absolute(path) != OK) {
		return refuse("the folder could not be made");
	}
	if (!gl::load(api, text(rs->get_current_rendering_driver_name()), text(rs->get_video_adapter_api_version()), why)) {
		return refuse(why);
	}
	context = api.current_context();
	// On ANGLE with an AMD card, mapping a pixel buffer waits for all the card has queued (#659). ANGLE's own test for that
	// is the same. CALL_RECORDER_READBACK=buffer is for the bench only.
	shared = text(rs->get_current_rendering_driver_name()) == "opengl3_angle" && rs->get_video_adapter_vendor().contains("AMD") &&
			OS::get_singleton()->get_environment("CALL_RECORDER_READBACK") != "buffer";
	box_w = w;
	box_h = h;
	out_w = out_h = wanted_w = wanted_h = 0;
	checked_texture = 0;
	{
		KeepGlState keep(api);
		api.GenFramebuffers(1, &source_fbo);
		api.GenFramebuffers(1, &target_fbo);
		api.GenTextures(1, &target);
		for (Slot &s : slots) {
			api.GenBuffers(1, &s.buffer);
			if (api.has_timer) {
				api.GenQueries(1, &s.query);
			}
		}
		if (!make_target(w & ~1, h & ~1)) {
			free_gl();
			return refuse("the graphics card refused the small picture");
		}
		for (Slot &s : slots) { // a refusal here leaves every slot on the pixel buffer
			if (shared) {
				s.picture = make_shared_picture(api, out_w, out_h);
				shared = s.picture != nullptr;
			}
		}
		if (!shared) {
			for (Slot &s : slots) {
				drop_picture(s);
			}
		}
	}
	out_w = out_h = 0; // the first frame sets the real size

	EncoderSettings settings;
	settings.fps = fps;
	settings.kbps = kbps;
	// For the bench only: 1 or 0 instead of the system's default.
	const String hardware = OS::get_singleton()->get_environment("CALL_RECORDER_HARDWARE");
	settings.hardware = hardware.is_empty() ? encoder_hardware_by_default() : hardware == "1";
	worker.reset(); // joins a worker that is still finishing
	worker = std::make_unique<SegmentWorker>(text(path), settings);
	captured = dropped = main_us = main_worst_us = 0;
	gpu_ns = gpu_timed = 0;
	reason.clear();
	running = true;
	return true;
}

bool CallRecorderNative::make_target(int w, int h) {
	api.BindBuffer(gl::PIXEL_UNPACK_BUFFER, 0); // otherwise the null below means "from this buffer"
	api.BindTexture(gl::TEXTURE_2D, target);
	api.TexImage2D(gl::TEXTURE_2D, 0, gl::RGBA8, w, h, 0, gl::RGBA, gl::UNSIGNED_BYTE, nullptr);
	api.BindFramebuffer(gl::DRAW_FRAMEBUFFER, target_fbo);
	api.FramebufferTexture2D(gl::DRAW_FRAMEBUFFER, gl::COLOR_ATTACHMENT0, gl::TEXTURE_2D, target, 0);
	const bool complete = api.CheckFramebufferStatus(gl::DRAW_FRAMEBUFFER) == gl::FRAMEBUFFER_COMPLETE;
	out_w = complete ? w : 0; // 0: there is no target to use, and the next frame tries again
	out_h = complete ? h : 0;
	return complete;
}

void CallRecorderNative::drop_picture(Slot &slot) {
	if (slot.picture) {
		slot.picture->free_gl(api);
		slot.picture.reset();
	}
}

// The free slot's picture at the recorded size. One that is refused now sends the rest of the recording through the buffers.
void CallRecorderNative::ready_picture(Slot &slot) {
	if (shared && slot.picture && slot.picture->width == out_w && slot.picture->height == out_h) {
		return;
	}
	drop_picture(slot);
	if (shared) {
		slot.picture = make_shared_picture(api, out_w, out_h);
		shared = slot.picture != nullptr;
	}
}

// Works out the recorded size and, on a change, makes the new target. False: skip this frame.
bool CallRecorderNative::settle_size(int src_w, int src_h, int64_t now) {
	const double scale = std::min({ 1.0, (double)box_w / src_w, (double)box_h / src_h });
	const auto even = [&](int size, int box) { return std::clamp((int)std::lround(size * scale / 2) * 2, 2, box & ~1); };
	const int w = even(src_w, box_w), h = even(src_h, box_h);
	if (w == out_w && h == out_h) {
		wanted_w = wanted_h = 0;
		return true;
	}
	if (out_w != 0) {
		if (w != wanted_w || h != wanted_h) {
			wanted_w = w;
			wanted_h = h;
			wanted_since = now;
		}
		if (now - wanted_since < RESIZE_SETTLE_US) {
			return false;
		}
	}
	checked_texture = 0;
	return make_target(w, h);
}

void CallRecorderNative::capture(int64_t texture_handle, int src_w, int src_h) {
	if (!running || texture_handle <= 0 || src_w < 2 || src_h < 2) {
		return;
	}
	const int64_t begin = steady_us();
	captured++;
	// A slot whose shared picture the worker still has to read is as busy as one the graphics card is still filling.
	const auto last = shared ? std::end(slots) : std::begin(slots) + BUFFER_SLOTS;
	const auto slot = std::find_if(std::begin(slots), last,
			[](const Slot &s) { return !s.fence && !(s.picture && s.picture->busy()); });
	if (slot == last || !context_is_ours()) {
		dropped++;
		return;
	}
	{
		KeepGlState keep(api);
		if (!settle_size(src_w, src_h, begin)) {
			captured--; // a window being resized is not a slow computer
			return;
		}
		api.Disable(gl::SCISSOR_TEST);
		api.BindFramebuffer(gl::READ_FRAMEBUFFER, source_fbo);
		api.FramebufferTexture2D(gl::READ_FRAMEBUFFER, gl::COLOR_ATTACHMENT0, gl::TEXTURE_2D, (gl::Uint)texture_handle, 0);
		if (checked_texture != texture_handle) {
			if (api.CheckFramebufferStatus(gl::READ_FRAMEBUFFER) != gl::FRAMEBUFFER_COMPLETE) {
				api.FramebufferTexture2D(gl::READ_FRAMEBUFFER, gl::COLOR_ATTACHMENT0, gl::TEXTURE_2D, 0, 0);
				dropped++;
				return;
			}
			checked_texture = texture_handle;
		}
		ready_picture(*slot);
		api.BindFramebuffer(gl::DRAW_FRAMEBUFFER, slot->picture ? slot->picture->framebuffer : target_fbo);
		gl::Int active = 1; // one query of a kind at a time: not while the game or another library is timing something
		if (api.has_timer) {
			api.GetQueryiv(gl::TIME_ELAPSED, gl::CURRENT_QUERY, &active);
		}
		if (!active) {
			api.BeginQuery(gl::TIME_ELAPSED, slot->query);
		}
		api.BlitFramebuffer(0, 0, src_w, src_h, 0, 0, out_w, out_h, gl::COLOR_BUFFER_BIT, gl::LINEAR);
		if (!active) {
			api.EndQuery(gl::TIME_ELAPSED);
			slot->timing = true; // an earlier result nobody read is gone
		}
		// Let go of the game's texture, so that the game can free it.
		api.FramebufferTexture2D(gl::READ_FRAMEBUFFER, gl::COLOR_ATTACHMENT0, gl::TEXTURE_2D, 0, 0);

		if (!slot->picture) {
			api.BindFramebuffer(gl::READ_FRAMEBUFFER, target_fbo);
			api.BindBuffer(gl::PIXEL_PACK_BUFFER, slot->buffer);
			const size_t size = (size_t)out_w * out_h * 4;
			if (slot->size != size) {
				api.BufferData(gl::PIXEL_PACK_BUFFER, (ptrdiff_t)size, nullptr, gl::STREAM_READ);
				slot->size = size;
			}
			api.PixelStorei(gl::PACK_ALIGNMENT, 4);
			api.PixelStorei(gl::PACK_ROW_LENGTH, 0);
			api.PixelStorei(gl::PACK_SKIP_ROWS, 0);
			api.PixelStorei(gl::PACK_SKIP_PIXELS, 0);
			api.ReadPixels(0, 0, out_w, out_h, gl::RGBA, gl::UNSIGNED_BYTE, nullptr); // into the buffer, later
		}
		slot->fence = api.FenceSync(gl::SYNC_GPU_COMMANDS_COMPLETE, 0);
	}
	if (!slot->fence) {
		dropped++;
		return;
	}
	slot->width = out_w;
	slot->height = out_h;
	slot->at_us = begin;
	slot->wall_ms = ::wall_ms();
	in_flight.push_back((int)(slot - std::begin(slots)));
	const int64_t took = steady_us() - begin;
	main_us += took;
	main_worst_us = std::max(main_worst_us, took);
}

// Adds up the times that are ready. One that is not is asked for again on a later frame; nothing here waits.
void CallRecorderNative::read_timers() {
	for (Slot &s : slots) {
		if (!s.timing) {
			continue;
		}
		gl::Uint ready = 0;
		api.GetQueryObjectuiv(s.query, gl::QUERY_RESULT_AVAILABLE, &ready);
		if (ready) {
			uint64_t took = 0;
			api.GetQueryObjectui64v(s.query, gl::QUERY_RESULT, &took);
			gpu_ns += (int64_t)took;
			gpu_timed++;
			s.timing = false;
		}
	}
}

// Takes the pictures the graphics card has finished, and never waits for one that it has not.
void CallRecorderNative::collect() {
	while (!in_flight.empty()) {
		Slot &s = slots[in_flight.front()];
		const gl::Enum state = api.ClientWaitSync(s.fence, 0, 0);
		if (state != gl::ALREADY_SIGNALED && state != gl::CONDITION_SATISFIED && state != gl::WAIT_FAILED) {
			return;
		}
		bool kept = false;
		if (state != gl::WAIT_FAILED && s.picture) {
			Frame f;
			f.rgba = worker->spare_buffer();
			f.picture = s.picture->hand_over(); // the worker reads it; a frame that is not taken gives it back at once
			f.width = s.width;
			f.height = s.height;
			f.at_us = s.at_us;
			f.wall_ms = s.wall_ms;
			kept = worker->push(std::move(f));
		} else if (state != gl::WAIT_FAILED) {
			gl::Int before = 0;
			api.GetIntegerv(gl::PIXEL_PACK_BUFFER_BINDING, &before);
			api.BindBuffer(gl::PIXEL_PACK_BUFFER, s.buffer);
			if (const void *p = api.MapBufferRange(gl::PIXEL_PACK_BUFFER, 0, (ptrdiff_t)s.size, gl::MAP_READ_BIT)) {
				Frame f;
				f.rgba = worker->spare_buffer();
				f.rgba.assign((const uint8_t *)p, (const uint8_t *)p + s.size);
				f.width = s.width;
				f.height = s.height;
				f.at_us = s.at_us;
				f.wall_ms = s.wall_ms;
				kept = api.UnmapBuffer(gl::PIXEL_PACK_BUFFER) && worker->push(std::move(f));
			}
			api.BindBuffer(gl::PIXEL_PACK_BUFFER, before);
		}
		if (!kept) {
			dropped++;
		}
		api.DeleteSync(s.fence);
		s.fence = nullptr;
		in_flight.pop_front();
	}
}

Array CallRecorderNative::poll() {
	Array out;
	if (!worker) {
		return out;
	}
	if (running && context_is_ours()) {
		const int64_t begin = steady_us();
		collect();
		read_timers();
		const int64_t took = steady_us() - begin;
		main_us += took;
		main_worst_us = std::max(main_worst_us, took);
	}
	for (const Segment &s : worker->take()) {
		out.push_back(described(s));
	}
	return out;
}

void CallRecorderNative::stop() {
	if (!running) {
		return;
	}
	running = false;
	if (context_is_ours()) {
		collect();
		read_timers();
		KeepGlState keep(api);
		free_gl();
	} else { // the window is gone, and the objects with it
		source_fbo = target_fbo = target = 0;
		for (Slot &s : slots) {
			s = Slot();
		}
		in_flight.clear();
	}
	context = nullptr;
	worker->finish();
}

void CallRecorderNative::free_gl() {
	for (Slot &s : slots) {
		if (s.fence) {
			api.DeleteSync(s.fence);
		}
		api.DeleteBuffers(1, &s.buffer);
		if (s.query) {
			api.DeleteQueries(1, &s.query);
		}
		drop_picture(s); // the worker may still be reading its memory, which stays until it has
		s = Slot();
	}
	in_flight.clear();
	api.DeleteFramebuffers(1, &source_fbo);
	api.DeleteFramebuffers(1, &target_fbo);
	api.DeleteTextures(1, &target);
	source_fbo = target_fbo = target = 0;
}

Dictionary CallRecorderNative::stats() const {
	Dictionary d;
	d["running"] = running;
	d["finished"] = !worker || worker->finished.load(); // every segment is ready for poll()
	d["reason"] = text(reason);
	d["captured"] = captured;
	d["dropped"] = dropped + (worker ? worker->unread.load() : 0);
	d["encoded"] = worker ? worker->encoded.load() : 0;
	d["main_us"] = main_us;
	d["main_worst_us"] = main_worst_us;
	d["gpu_us"] = gpu_ns / 1000;
	d["gpu_timed"] = gpu_timed;
	d["encoder_cpu_us"] = worker ? worker->cpu_us.load() : 0;
	d["process_cpu_us"] = process_cpu_us(); // Windows encodes on threads of its own, which only this counts
	d["encoder"] = worker ? text(worker->kind()) : String("none");
	d["readback"] = shared ? "surface" : "buffer";
	d["width"] = out_w;
	d["height"] = out_h;
	return d;
}

Dictionary CallRecorderNative::encode_check(const String &folder) {
	std::string why;
	const String path = ProjectSettings::get_singleton()->globalize_path(folder);
	if (!encoder_available(why)) {
		return described({ "", 0, 0, 0, why });
	}
	if (path.is_empty() || DirAccess::make_dir_recursive_absolute(path) != OK) {
		return described({ "", 0, 0, 0, "the folder could not be made" });
	}
	EncoderSettings settings;
	settings.hardware = encoder_hardware_by_default();
	SegmentWorker check(text(path), settings);
	const int64_t begin = steady_us();
	for (int i = 0; i < (int)SegmentWorker::MAX_QUEUE; i++) { // as many as the queue surely takes
		Frame f;
		f.width = 320;
		f.height = 240;
		f.rgba.assign((size_t)f.width * f.height * 4, (uint8_t)(60 * i));
		f.at_us = begin + i * 1000000LL / settings.fps;
		f.wall_ms = ::wall_ms();
		check.push(std::move(f));
	}
	check.finish();
	while (!check.finished) {
		std::this_thread::sleep_for(std::chrono::milliseconds(5));
	}
	const std::vector<Segment> done = check.take();
	return described(done.size() == 1 ? done[0] : Segment{ "", 0, 0, 0, "the encoder gave no file" });
}

void CallRecorderNative::_bind_methods() {
	ClassDB::bind_method(D_METHOD("start", "folder", "w", "h", "fps", "kbps"), &CallRecorderNative::start);
	ClassDB::bind_method(D_METHOD("capture", "texture_handle", "src_w", "src_h"), &CallRecorderNative::capture);
	ClassDB::bind_method(D_METHOD("poll"), &CallRecorderNative::poll);
	ClassDB::bind_method(D_METHOD("stop"), &CallRecorderNative::stop);
	ClassDB::bind_method(D_METHOD("stats"), &CallRecorderNative::stats);
	ClassDB::bind_method(D_METHOD("encode_check", "folder"), &CallRecorderNative::encode_check);
}

extern "C" GDE_EXPORT GDExtensionBool call_recorder_init(GDExtensionInterfaceGetProcAddress get_proc_address,
		GDExtensionClassLibraryPtr library, GDExtensionInitialization *initialization) {
	GDExtensionBinding::InitObject init(get_proc_address, library, initialization);
	init.register_initializer([](ModuleInitializationLevel level) {
		if (level == MODULE_INITIALIZATION_LEVEL_SCENE) {
			GDREGISTER_CLASS(CallRecorderNative);
		}
	});
	init.register_terminator([](ModuleInitializationLevel) {});
	init.set_minimum_library_initialization_level(MODULE_INITIALIZATION_LEVEL_SCENE);
	return init.init();
}
