extends RefCounted
## A hub on the loopback address: it takes POSTs, remembers them and answers as told. Call poll() every frame.

var server := TCPServer.new()
var localhost := IP.resolve_hostname("localhost")  # the address a client of "localhost" reaches for first
var tls: TLSOptions = null
var code := 200
var headers: PackedStringArray = []
var answers := true  # false: take everything and say nothing
var early := false  # answer as soon as the headers are in, before the body
var closes_early := false  # and then drop the connection, reading no more
var requests: Array = []  # {line, headers, body, started_us, complete}
var bytes_seen := 0  # every byte of every request, headers included
var _connections: Array = []


func start() -> int:
	server.listen(0, localhost if tls else "127.0.0.1")
	return server.get_local_port()


func url() -> String:
	return "%s://%s:%d" % ["https" if tls else "http", "localhost" if tls else "127.0.0.1", server.get_local_port()]


func poll() -> void:
	while server.is_connection_available():
		var tcp := server.take_connection()
		var stream: StreamPeer = tcp
		if tls:
			var secure := StreamPeerTLS.new()
			secure.accept_stream(tcp, tls)
			stream = secure
		_connections.append({"tcp": tcp, "stream": stream, "raw": PackedByteArray(), "request": {}, "answered": false, "done": false})
	for c: Dictionary in _connections:
		if not c.done:
			_serve(c)


func _serve(c: Dictionary) -> void:
	c.tcp.poll()
	if c.tcp.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		c.done = true
		return
	if c.stream is StreamPeerTLS:
		if c.stream.get_status() not in [StreamPeerTLS.STATUS_HANDSHAKING, StreamPeerTLS.STATUS_CONNECTED]:
			c.done = true
			return
		c.stream.poll()
		if c.stream.get_status() != StreamPeerTLS.STATUS_CONNECTED:
			return
	var n: int = c.stream.get_available_bytes()
	while n > 0:
		var got: PackedByteArray = c.stream.get_partial_data(n)[1]
		if got.is_empty():
			break
		bytes_seen += got.size()
		if c.request.is_empty():
			c.raw.append_array(got)
			_parse(c)
		else:
			c.request.body.append_array(got)
		c.stream.poll()
		n = c.stream.get_available_bytes() if c.tcp.get_status() == StreamPeerTCP.STATUS_CONNECTED else 0
	if c.request.is_empty():
		return
	c.request.complete = c.request.body.size() >= int(c.request.headers.get("content-length", "0"))
	if answers and not c.answered and (early or c.request.complete):
		var reply := "HTTP/1.1 %d Answer\r\nContent-Length: 2\r\n%s\r\n{}" % [code, "".join(Array(headers).map(func(h: String) -> String: return h + "\r\n"))]
		c.stream.put_data(reply.to_ascii_buffer())
		c.answered = true
		if closes_early:
			c.done = true
			if c.stream is StreamPeerTLS:
				c.stream.disconnect_from_stream()
			c.tcp.disconnect_from_host()


func _parse(c: Dictionary) -> void:
	var end := -1
	for i in c.raw.size() - 3:
		if c.raw[i] == 13 and c.raw[i + 1] == 10 and c.raw[i + 2] == 13 and c.raw[i + 3] == 10:
			end = i
			break
	if end < 0:
		return
	var lines: PackedStringArray = c.raw.slice(0, end).get_string_from_ascii().split("\r\n")
	var found := {}
	for i in range(1, lines.size()):
		found[lines[i].get_slice(":", 0).to_lower()] = lines[i].substr(lines[i].find(":") + 1).strip_edges()
	c.request = {"line": lines[0], "headers": found, "body": c.raw.slice(end + 4), "started_us": Time.get_ticks_usec(), "complete": false}
	requests.append(c.request)
