extends RefCounted
## The fakes for the outside parts: the clock, the native recorder (with the two pictures it is handed) and the transport.

const GAME_HANDLE := 111
const BLANK_HANDLE := 999


class Clock extends RefCounted:
	var wall: int = int(Time.get_unix_time_from_system() * 1000.0)
	var us: int = 1000000

	func now_ms() -> int:
		return wall

	func mono_us() -> int:
		return us

	func advance(ms: int) -> void:
		wall += ms
		us += ms * 1000


class Native extends RefCounted:
	var clock: Clock
	var usable := true  # what the platform checks answer
	var start_ok := true  # false: the library refuses, as when the GL loader is missing a function
	var instances: Array = []
	var captures: Array = []  # every handle passed to capture, in order
	var us_per_capture := 300  # what one capture costs the main thread, in recorders made from now on
	var drop_every := 0  # drop every nth frame
	var encoder_us_per_frame := 2000
	var gpu_us_per_capture := 0  # 0: the driver has no timer query

	func _init(c: Clock) -> void:
		clock = c

	func available() -> bool:
		return usable

	func make() -> Object:
		var r := Instance.new()
		r.clock = clock
		r.seen = captures
		r.start_ok = start_ok
		r.us_per_capture = us_per_capture
		r.drop_every = drop_every
		r.encoder_us_per_frame = encoder_us_per_frame
		r.gpu_us_per_capture = gpu_us_per_capture
		instances.append(r)
		return r

	func game_picture(_node: Node) -> Dictionary:
		return {"handle": GAME_HANDLE, "width": 1600, "height": 900}

	func blank_picture() -> Dictionary:
		return {"handle": BLANK_HANDLE, "width": 854, "height": 480}

	## The instance that is recording the game now, or null.
	func live() -> Instance:
		for i in range(instances.size() - 1, -1, -1):
			var r: Instance = instances[i]
			if r.running and not r.folder.ends_with("warm"):
				return r
		return null


class Instance extends RefCounted:
	var clock: Clock
	var seen: Array
	var start_ok := true
	var folder := ""
	var fps := 0
	var running := false
	var finishes := true  # false: the worker is still writing after stop()
	var out: Array = []
	var files := 0
	var captured := 0
	var dropped := 0
	var encoded := 0
	var main_us := 0
	var encoder_cpu_us := 0
	var unsaved := 0
	var broken := false  # after an encoder error nothing more is written
	var us_per_capture := 300
	var drop_every := 0
	var encoder_us_per_frame := 2000
	var gpu_us_per_capture := 0
	var gpu_us := 0
	var gpu_timed := 0
	var slots := 3  # pictures the library can have on their way from the graphics card
	var fence_us := 0  # how long one takes to arrive; only a poll() after that frees its slot
	var arriving: Array = []  # when each busy slot's picture is there

	func start(p_folder: String, _w: int, _h: int, p_fps: int, _kbps: int) -> bool:
		folder = p_folder
		fps = p_fps
		running = start_ok
		if running:
			DirAccess.make_dir_recursive_absolute(folder)
		return running

	func capture(handle: int, _w: int, _h: int) -> void:
		if not running:
			return
		seen.append(handle)
		captured += 1
		main_us += us_per_capture
		if arriving.size() >= slots or (drop_every and captured % drop_every == 0):
			dropped += 1
		else:
			arriving.append(clock.us + fence_us)
			gpu_us += gpu_us_per_capture
			gpu_timed += 1 if gpu_us_per_capture else 0
			encoded += 1
			encoder_cpu_us += encoder_us_per_frame
			unsaved += 0 if broken else 1

	## A finished segment, with its file, for the next poll(). As the library: one over 6 MB comes like any other, and the
	## addon judges it.
	func segment(at: int = -1, dur: int = 60000, bytes: int = 64) -> String:
		var path := folder.path_join("seg-%d-%d.mp4" % [get_instance_id(), files])
		files += 1
		var f := FileAccess.open(path, FileAccess.WRITE)
		var data := PackedByteArray()
		data.resize(bytes)
		f.store_buffer(data)
		f.close()
		unsaved = 0
		out.append({"path": path, "at": clock.wall - dur if at < 0 else at, "dur": dur, "bytes": bytes, "error": ""})
		return path

	func fail_segment() -> void:
		broken = true
		unsaved = 0
		out.append({"path": "", "at": clock.wall, "dur": 0, "bytes": 0, "error": "the encoder failed"})

	func poll() -> Array:
		arriving = arriving.filter(func(there: int) -> bool: return there > clock.us)
		if not running and not finishes:
			return []  # the last file is not written yet
		var got := out
		out = []
		return got

	func stop() -> void:
		if not running:
			return
		running = false
		if unsaved:
			segment(-1, unsaved * 66)

	func stats() -> Dictionary:
		return {"running": running, "finished": not running and finishes, "reason": "" if start_ok else "a GL function is missing",
				"captured": captured, "dropped": dropped, "encoded": encoded, "main_us": main_us, "encoder_cpu_us": encoder_cpu_us,
				"gpu_us": gpu_us, "gpu_timed": gpu_timed}


class Transport extends RefCounted:
	var clock: Clock
	var sent: Array = []  # {url, at, file, headers, size}
	var answer: Dictionary = {}
	var busy := false
	var cancelled := 0

	func send(request: Dictionary) -> int:
		assert(not busy, "one upload at a time")
		var r := request.duplicate()
		r["size"] = FileAccess.get_file_as_bytes(request.file).size()
		sent.append(r)
		busy = true
		return OK

	func poll() -> Dictionary:
		var a := answer
		if not a.is_empty():
			answer = {}
			busy = false
		return a

	func cancel() -> void:
		cancelled += 1
		busy = false
		answer = {}

	func respond(code: int, retry_after: int = 10, result: int = HTTPRequest.RESULT_SUCCESS) -> void:
		answer = {"result": result, "code": code, "retry_after": retry_after}

	## The value of one query field of the nth request.
	func field(n: int, name: String) -> String:
		for pair: String in str(sent[n].url).get_slice("?", 1).split("&"):
			if pair.get_slice("=", 0) == name:
				return pair.get_slice("=", 1).uri_decode()
		return ""
