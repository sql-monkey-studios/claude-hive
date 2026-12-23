extends RefCounted
## One HTTP/1.1 POST at a time, on a thread of its own, in small pieces and no faster than bytes_per_second, so that an upload
## does not fill the line an online match is using. Godot's HTTPRequest has no speed limit. The hub may answer before the body is
## sent (404, 410, 429, 507): the answer is looked for between pieces and the sending stops. Nothing is logged: the URL holds the
## call code and the session id.

const PIECE := 4096
const DEFAULT_RETRY_AFTER_S := 10
const MAX_RETRY_AFTER_S := 3600
const MAX_REPLY_BYTES := 65536

var clock: Object = preload("clock.gd").new()
var tls_options: TLSOptions = null  # null: TLSOptions.client(), which checks the certificate and the name
var bytes_per_second := 125000  # 1 Mbit/s
var connect_timeout_ms := 10000
var total_timeout_ms := 90000
var resolver: Object = IP
var new_thread: Callable = func() -> Object: return Thread.new()

var _thread: Object = null  # a Thread
var _cancelled := false


## `request` is {url, at, file, headers}. `at` and `sentAt` are added to the URL just before the headers go out. https only,
## but for a hub on this computer.
func send(request: Dictionary) -> int:
	if _thread:
		return ERR_BUSY
	var target := split_url(str(request.url))
	if target.is_empty():
		return ERR_INVALID_PARAMETER
	_cancelled = false
	_thread = new_thread.call()
	var error: int = _thread.start(_run.bind(target, int(request.at), str(request.file), PackedStringArray(request.headers)))
	if error != OK:
		_thread = null
	return error


## {} until the upload is over, then, once, {result (HTTPRequest.RESULT_*), code, retry_after}.
func poll() -> Dictionary:
	if not _thread or _thread.is_alive():
		return {}
	var result: Dictionary = _thread.wait_to_finish()
	_thread = null
	return result


func cancel() -> void:
	if not _thread:
		return
	_cancelled = true
	_thread.wait_to_finish()
	_thread = null


static func split_url(url: String) -> Dictionary:
	var scheme := url.get_slice("://", 0)
	var rest := url.trim_prefix(scheme + "://")
	var slash := rest.find("/")
	if rest == url or slash < 1:
		return {}
	var authority := rest.left(slash)
	var host := authority.get_slice(":", 0)
	var tls := scheme == "https"
	if not tls and not (scheme == "http" and host in ["127.0.0.1", "localhost"]):
		return {}
	var port := int(authority.get_slice(":", 1)) if authority.contains(":") else (443 if tls else 80)
	return {"tls": tls, "host": host, "port": port, "authority": authority, "path": rest.substr(slash)}


static func _failed(result: int) -> Dictionary:
	return {"result": result, "code": 0, "retry_after": 0}


func _run(target: Dictionary, at: int, file: String, headers: PackedStringArray) -> Dictionary:
	var began := Time.get_ticks_msec()
	var body := FileAccess.get_file_as_bytes(file)
	if body.is_empty():
		return _failed(HTTPRequest.RESULT_REQUEST_FAILED)

	var reached: Variant = _connect(target.host, target.port, began)
	if not reached is StreamPeerTCP:
		return _failed(reached)
	var tcp: StreamPeerTCP = reached
	var stream: StreamPeer = tcp
	if target.tls:
		var secure := StreamPeerTLS.new()
		if secure.connect_to_stream(tcp, target.host, tls_options if tls_options else TLSOptions.client()) != OK:
			return _failed(HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR)
		while secure.get_status() == StreamPeerTLS.STATUS_HANDSHAKING:
			if not _wait(began, connect_timeout_ms):
				return _failed(HTTPRequest.RESULT_TIMEOUT)
			secure.poll()
		if secure.get_status() != StreamPeerTLS.STATUS_CONNECTED:
			return _failed(HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR)
		stream = secure

	var sent_at: int = clock.now_ms()
	var head := "POST %s&at=%d&sentAt=%d HTTP/1.1\r\nHost: %s\r\nContent-Length: %d\r\nConnection: close\r\n" % [target.path,
			mini(at, sent_at), sent_at, target.authority, body.size()]
	for header in headers:
		head += header + "\r\n"
	var data := (head + "\r\n").to_utf8_buffer()
	data.append_array(body)

	var reply := PackedByteArray()
	var offset := 0
	var next_us := 0
	var open := true
	while open:
		open = _read(stream, reply)
		var answer := _answer(reply)
		if not answer.is_empty():
			tcp.disconnect_from_host()
			return answer
		if not open or not _wait(began, total_timeout_ms):
			break
		var now := Time.get_ticks_usec()
		if offset >= data.size() or now < next_us:
			continue
		var put: Array = stream.put_partial_data(data.slice(offset, offset + PIECE))
		if put[0] != OK:  # the hub may have answered and closed
			_read(stream, reply)
			break
		offset += put[1]
		next_us = maxi(next_us, now) + int(put[1]) * 1000000 / bytes_per_second
	tcp.disconnect_from_host()
	var last := _answer(reply)
	if not last.is_empty():
		return last
	if _cancelled or Time.get_ticks_msec() - began >= total_timeout_ms:
		return _failed(HTTPRequest.RESULT_TIMEOUT)
	return _failed(HTTPRequest.RESULT_CONNECTION_ERROR)


# A connection to the first of the name's addresses that takes one. The name is looked up on the resolver's own thread, so
# that the connect limit and cancel() reach a slow name server too. An address that does not answer gets its share of the
# time left, not all of it. Gives a StreamPeerTCP, or the HTTPRequest.RESULT_* that says why there is none.
func _connect(host: String, port: int, began: int) -> Variant:
	var id: int = resolver.resolve_hostname_queue_item(host)
	if id == IP.RESOLVER_INVALID_ID:
		return HTTPRequest.RESULT_CANT_RESOLVE
	while resolver.get_resolve_item_status(id) == IP.RESOLVER_STATUS_WAITING and _wait(began, connect_timeout_ms):
		pass
	var status: int = resolver.get_resolve_item_status(id)
	var addresses: Array = resolver.get_resolve_item_addresses(id) if status == IP.RESOLVER_STATUS_DONE else []
	resolver.erase_resolve_item(id)
	if status == IP.RESOLVER_STATUS_WAITING:
		return HTTPRequest.RESULT_TIMEOUT
	if addresses.is_empty():
		return HTTPRequest.RESULT_CANT_RESOLVE
	var why := HTTPRequest.RESULT_CANT_CONNECT
	for i in addresses.size():
		var left := connect_timeout_ms - (Time.get_ticks_msec() - began)
		if _cancelled or left <= 0:
			return HTTPRequest.RESULT_TIMEOUT
		var tried := Time.get_ticks_msec()
		var share: int = left / (addresses.size() - i)
		var tcp := StreamPeerTCP.new()
		if tcp.connect_to_host(str(addresses[i]), port) != OK:
			continue
		while tcp.get_status() == StreamPeerTCP.STATUS_CONNECTING and _wait(tried, share):
			tcp.poll()
		if tcp.get_status() == StreamPeerTCP.STATUS_CONNECTED:
			return tcp
		if tcp.get_status() == StreamPeerTCP.STATUS_CONNECTING:
			why = HTTPRequest.RESULT_TIMEOUT
	return why


# A short sleep; false when cancelled or past the limit.
func _wait(began: int, limit_ms: int) -> bool:
	OS.delay_msec(2)
	return not _cancelled and Time.get_ticks_msec() - began < limit_ms


# Takes what has arrived. False once the connection is gone.
func _read(stream: StreamPeer, into: PackedByteArray) -> bool:
	var secure := stream as StreamPeerTLS
	var tcp := stream as StreamPeerTCP
	if secure:
		secure.poll()
		if secure.get_status() != StreamPeerTLS.STATUS_CONNECTED:
			return false
	else:
		tcp.poll()
		if tcp.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			return false
	var n := stream.get_available_bytes()
	if n > 0 and into.size() < MAX_REPLY_BYTES:
		into.append_array(stream.get_partial_data(mini(n, MAX_REPLY_BYTES))[1])
	return true


# {} until the reply's headers are complete.
static func _answer(reply: PackedByteArray) -> Dictionary:
	var text := reply.get_string_from_ascii()
	var end := text.find("\r\n\r\n")
	if end < 0:
		return {}
	var lines := text.left(end).split("\r\n")
	var code := int(lines[0].get_slice(" ", 1))
	if not lines[0].begins_with("HTTP/") or code < 200:
		return {}
	var retry_after := DEFAULT_RETRY_AFTER_S
	for line in lines:
		if line.get_slice(":", 0).strip_edges().to_lower() == "retry-after":
			var value := line.get_slice(":", 1).strip_edges()
			if value.is_valid_int() and int(value) > 0:
				retry_after = mini(int(value), MAX_RETRY_AFTER_S)
	return {"result": HTTPRequest.RESULT_SUCCESS, "code": code, "retry_after": retry_after}
