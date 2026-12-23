extends "res://t.gd"
## The real uploader against a hub on the loopback address.

const Uploader := preload("res://addons/call_recorder/uploader.gd")
const Hub := preload("res://fake_hub.gd")


func make_file(size: int) -> String:
	var folder := new_dir()
	DirAccess.make_dir_recursive_absolute(folder)
	var data := PackedByteArray()
	data.resize(size)
	for i in range(0, size, 997):
		data[i] = i % 251
	var file := FileAccess.open(folder.path_join("s.mp4"), FileAccess.WRITE)
	file.store_buffer(data)
	file.close()
	return folder.path_join("s.mp4")


func uploader() -> RefCounted:
	var u := Uploader.new()
	u.clock = clock
	return u


func request(hub: RefCounted, file: String, at: int = -1) -> Dictionary:
	return {"url": hub.url() + "/calls/screen/" + CODE + "?player=Tess&seq=0", "at": clock.wall - 60000 if at < 0 else at, "file": file,
			"headers": PackedStringArray(["Content-Type: video/mp4"])}


## Runs the hub until the uploader has its result, at most `limit_ms`.
func finish(u: RefCounted, hub: RefCounted, limit_ms: int = 20000) -> Dictionary:
	var began := Time.get_ticks_msec()
	while Time.get_ticks_msec() - began < limit_ms:
		hub.poll()
		var result: Dictionary = u.poll()
		if not result.is_empty():
			hub.poll()
			return result
		await tree.process_frame
	u.cancel()
	return {}


func upload(hub: RefCounted, size: int = 2000) -> Dictionary:
	var u := uploader()
	u.send(request(hub, make_file(size)))
	return await finish(u, hub)


func test_the_limits_of_the_plan_are_the_defaults() -> void:
	var u := Uploader.new()
	check("1 Mbit/s", u.bytes_per_second == 125000)
	check("10 s to connect, 90 s in all", u.connect_timeout_ms == 10000 and u.total_timeout_ms == 90000)
	check("certificate checked: no options of its own", u.tls_options == null)
	var r: Node = Recorder.new()
	r.folder_root = new_dir()
	tree.root.add_child(r)
	nodes.append(r)
	check("the recorder uses it", r.transport.get_script() == Uploader and r.transport.tls_options == null and r.hub_url == "https://hive-hub.fly.dev")


func test_one_post_carries_the_file_and_sent_at() -> void:
	var hub := Hub.new()
	hub.start()
	var u := uploader()
	var file := make_file(20000)
	var at := clock.wall - 60000
	u.send(request(hub, file))
	var result := await finish(u, hub)
	check("200", result.get("result") == HTTPRequest.RESULT_SUCCESS and result.get("code") == 200)
	check("one request", hub.requests.size() == 1)
	var r: Dictionary = hub.requests[0]
	check("at and sentAt are appended", r.line == "POST /calls/screen/%s?player=Tess&seq=0&at=%d&sentAt=%d HTTP/1.1" % [CODE, at, clock.wall])
	check("headers", r.headers.get("content-type") == "video/mp4" and r.headers.get("content-length") == "20000" and r.headers.get("host") == "127.0.0.1:%d" % hub.server.get_local_port())
	check("the body is the file", r.body == FileAccess.get_file_as_bytes(file))


func test_at_never_passes_sent_at() -> void:
	var hub := Hub.new()
	hub.start()
	var u := uploader()
	u.send(request(hub, make_file(100), clock.wall + 5000))  # the clock stepped back since the recording
	await finish(u, hub)
	check("clamped", str(hub.requests[0].line).contains("&at=%d&sentAt=%d " % [clock.wall, clock.wall]))


func test_the_speed_is_limited() -> void:
	var hub := Hub.new()
	hub.start()
	var u := uploader()
	var began := Time.get_ticks_usec()
	u.send(request(hub, make_file(250000)))
	var ahead := 0
	var result := {}
	while result.is_empty() and Time.get_ticks_usec() - began < 20000000:
		hub.poll()
		ahead = maxi(ahead, hub.bytes_seen - int((Time.get_ticks_usec() - began) * 0.125))
		result = u.poll()
		await tree.process_frame
	var took := (Time.get_ticks_usec() - began) / 1000000.0
	check("arrived", result.get("code") == 200)
	check("250 KB take 2 s, took %.2f" % took, took >= 1.9)
	check("never ahead of 1 Mbit/s by more than two pieces, was %d" % ahead, ahead <= 8192)


func test_a_410_or_507_before_the_body_is_read_stops_the_sending() -> void:
	for code in [410, 507]:
		for closes in [false, true]:
			var hub := Hub.new()
			hub.early = true
			hub.closes_early = closes
			hub.code = code
			hub.start()
			var began := Time.get_ticks_msec()
			var result := await upload(hub, 1000000)  # 8 s at the limit
			var took := Time.get_ticks_msec() - began
			for i in 20:
				hub.poll()
				await tree.process_frame
			check("%d%s: answered" % [code, " and closed" if closes else ""], result.get("code") == code)
			check("%d: without waiting for the body, took %d ms" % [code, took], took < 2000)
			check("%d: the body is not sent, saw %d" % [code, hub.bytes_seen], hub.bytes_seen < 200000)


func test_retry_after_is_read_and_is_10_when_missing() -> void:
	var hub := Hub.new()
	hub.code = 429
	hub.headers = ["retry-AFTER: 33"]
	hub.start()
	check("33", (await upload(hub)).get("retry_after") == 33)
	hub.headers = []
	check("10", (await upload(hub)).get("retry_after") == 10)


func certificate(name: String = "localhost") -> Array:
	var crypto := Crypto.new()
	var key := crypto.generate_rsa(2048)
	return [key, crypto.generate_self_signed_certificate(key, "CN=%s,O=test,C=US" % name)]


func test_an_untrusted_certificate_gets_nothing_sent() -> void:
	var pair := certificate()
	var hub := Hub.new()
	hub.tls = TLSOptions.server(pair[0], pair[1])
	hub.start()
	var result := await upload(hub)
	check("refused", result.get("result") == HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR and result.get("code") == 0)
	check("not a byte of the request left", hub.requests.is_empty() and hub.bytes_seen == 0)
	# The same hub, its certificate trusted: it is the check above that refused.
	var trusting := uploader()
	trusting.tls_options = TLSOptions.client(pair[1])
	trusting.send(request(hub, make_file(50000)))
	result = await finish(trusting, hub)
	check("trusted: 200 over TLS", result.get("code") == 200 and hub.requests.size() == 1 and hub.requests[0].body.size() == 50000)
	# Trusted, but made for another name.
	pair = certificate("another.example")
	var other := Hub.new()
	other.tls = TLSOptions.server(pair[0], pair[1])
	other.start()
	var named := uploader()
	named.tls_options = TLSOptions.client(pair[1])
	named.send(request(other, make_file(100)))
	result = await finish(named, other)
	check("another name is refused", result.get("result") == HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR and other.bytes_seen == 0)


func test_plain_http_is_only_for_this_computer() -> void:
	var u := uploader()
	for url in ["http://example.com/calls/screen/x?a=1", "http://127.0.0.1.example.com/x?a=1", "ftp://127.0.0.1/x?a=1", "nonsense"]:
		check("refused: " + url, u.send({"url": url, "at": 0, "file": make_file(10), "headers": PackedStringArray()}) != OK)


func test_the_timeouts_and_a_dead_hub() -> void:
	var silent := Hub.new()
	silent.answers = false
	silent.start()
	var u := uploader()
	u.total_timeout_ms = 500
	u.send(request(silent, make_file(100)))
	var result := await finish(u, silent, 5000)
	check("no answer: gives up", result.get("result") == HTTPRequest.RESULT_TIMEOUT)
	var mute := TCPServer.new()  # takes the connection and never does the TLS handshake
	mute.listen(0, silent.localhost)
	u = uploader()
	u.connect_timeout_ms = 500
	var began := Time.get_ticks_msec()
	u.send({"url": "https://localhost:%d/x?a=1" % mute.get_local_port(), "at": 0, "file": make_file(10), "headers": PackedStringArray()})
	result = await finish(u, silent, 5000)
	check("no handshake: the connect limit", result.get("result") == HTTPRequest.RESULT_TIMEOUT and Time.get_ticks_msec() - began < 3000)
	mute.stop()
	mute.listen(0, "127.0.0.1")
	var port := mute.get_local_port()
	mute.stop()
	u = uploader()
	u.send({"url": "http://127.0.0.1:%d/x?a=1" % port, "at": 0, "file": make_file(10), "headers": PackedStringArray()})
	check("nobody there", (await finish(u, silent, 5000)).get("result") == HTTPRequest.RESULT_CANT_CONNECT)


func test_cancel_stops_an_upload_at_once() -> void:
	var hub := Hub.new()
	hub.start()
	var u := uploader()
	u.send(request(hub, make_file(2000000)))
	for i in 30:
		hub.poll()
		await tree.process_frame
	var began := Time.get_ticks_msec()
	u.cancel()
	check("at once", Time.get_ticks_msec() - began < 500 and u.poll().is_empty())
	check("and can send again", u.send(request(hub, make_file(100))) == OK)
	check("which arrives", (await finish(u, hub)).get("code") == 200)


## The system's resolver, answering what the test says.
class Resolver extends RefCounted:
	var addresses: Array = []
	var waiting := false  # never answers
	var asked: Array = []
	var erased := 0

	func resolve_hostname_queue_item(host: String) -> int:
		asked.append(host)
		return 0

	func get_resolve_item_status(_id: int) -> int:
		if waiting:
			return IP.RESOLVER_STATUS_WAITING
		return IP.RESOLVER_STATUS_ERROR if addresses.is_empty() else IP.RESOLVER_STATUS_DONE

	func get_resolve_item_addresses(_id: int) -> Array:
		return addresses

	func erase_resolve_item(_id: int) -> void:
		erased += 1


func named(resolver: Resolver, port: int) -> Array:
	var u := uploader()
	u.resolver = resolver
	u.connect_timeout_ms = 1000
	return [u, {"url": "http://localhost:%d/x?a=1" % port, "at": 0, "file": make_file(100), "headers": PackedStringArray()}]


func test_every_address_of_a_name_is_tried_within_the_connect_limit() -> void:
	var hub := Hub.new()
	var port := hub.start()  # 127.0.0.1 only
	var resolver := Resolver.new()
	resolver.addresses = ["127.0.0.2", "127.0.0.1"]  # nobody at the first: it refuses, or never answers
	var made := named(resolver, port)
	made[0].send(made[1])
	var result := await finish(made[0], hub, 5000)
	check("the second address is reached, got %s" % str(result), result.get("code") == 200 and hub.requests.size() == 1)
	check("asked by name", resolver.asked == ["localhost"] and resolver.erased == 1)
	check("the request still names it", not hub.requests.is_empty() and hub.requests[0].headers.get("host") == "localhost:%d" % port)


func test_a_name_that_does_not_resolve_ends_at_the_connect_limit_or_at_cancel() -> void:
	var hub := Hub.new()
	var resolver := Resolver.new()
	resolver.waiting = true
	var made := named(resolver, 9)
	var began := Time.get_ticks_msec()
	made[0].send(made[1])
	var result := await finish(made[0], hub, 5000)
	check("the connect limit, got %s" % str(result), result.get("result") == HTTPRequest.RESULT_TIMEOUT and Time.get_ticks_msec() - began < 3000)
	check("the query is given back", resolver.erased == 1)
	made = named(resolver, 9)
	made[0].connect_timeout_ms = 60000
	made[0].send(made[1])
	for i in 5:
		await tree.process_frame
	began = Time.get_ticks_msec()
	made[0].cancel()
	check("cancel at once", Time.get_ticks_msec() - began < 500 and resolver.erased == 2)
	resolver.waiting = false
	made = named(resolver, 9)
	made[0].send(made[1])
	check("no such name", (await finish(made[0], hub, 5000)).get("result") == HTTPRequest.RESULT_CANT_RESOLVE)


class DeadThread extends RefCounted:
	func start(_what: Callable) -> int:
		return ERR_CANT_CREATE

	func is_alive() -> bool:
		return false

	func wait_to_finish() -> Variant:
		return null


func test_a_thread_that_does_not_start_leaves_the_uploader_free() -> void:
	var hub := Hub.new()
	hub.start()
	var u := uploader()
	var real: Callable = u.new_thread
	u.new_thread = func() -> Object: return DeadThread.new()
	check("says why", u.send(request(hub, make_file(100))) == ERR_CANT_CREATE)
	u.new_thread = real
	check("the next send is taken", u.send(request(hub, make_file(100))) == OK)
	check("and arrives", (await finish(u, hub)).get("code") == 200)


## Runs the recorder and the hub until `done`, at most 10 s.
func drive(hub: RefCounted, done: Callable) -> void:
	var began := Time.get_ticks_msec()
	while not done.call() and Time.get_ticks_msec() - began < 10000:
		hub.poll()
		rec.tick()
		await tree.process_frame


func test_the_recorder_uploads_to_the_hub_and_obeys_its_410() -> void:
	var hub := Hub.new()
	hub.start()
	setup()
	cleanup()
	var r: Node = Recorder.new()  # the real uploader, the fake library
	r.auto_drive = false
	r.clock = clock
	r.native = native
	r.folder_root = new_dir()
	r.hub_url = hub.url()
	r.log_sink = func(line: String) -> void: lines.append(line)
	tree.root.add_child(r)
	nodes.append(r)
	rec = r
	dir = r.folder_root
	join()
	var file := segment(60000, 3000)
	var bytes := FileAccess.get_file_as_bytes(file)
	await drive(hub, func() -> bool: return not FileAccess.file_exists(file))
	check("stored and deleted here", hub.requests.size() == 1 and hub.requests[0].body == bytes and not FileAccess.file_exists(file))
	hub.code = 410
	segment()
	await drive(hub, func() -> bool: return not rec.is_recording() and files_left().is_empty())  # the current one too
	check("stopped", hub.requests.size() == 2 and not rec.is_recording() and files_left().is_empty())
