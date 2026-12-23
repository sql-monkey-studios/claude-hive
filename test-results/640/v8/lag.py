# V8 of docs/plans/640-desktop-call-recorder.md, on a simulated link: a proxy on 127.0.0.1:8788 to the local hub on 8787 whose
# upstream bytes, from every connection, wait in one FIFO queue drained at 3 Mbit/s. A small request goes through it every 100 ms.
#   python3 -I lag.py <seconds> <label>     (the hub runs; the sample, if any, uses hub=http://127.0.0.1:8788)
import asyncio, sys, time

RATE = 3_000_000 / 8  # bytes a second
seconds, label = float(sys.argv[1]), sys.argv[2]
sent = 0


async def main():
    global sent
    link = asyncio.Queue()

    async def drain():
        free = time.monotonic()
        while True:
            data, out = await link.get()
            free = max(free, time.monotonic()) + len(data) / RATE
            await asyncio.sleep(max(0, free - time.monotonic()))
            out.write(data)

    async def up(reader, out):
        global sent
        while data := await reader.read(1460):
            sent += len(data)
            await link.put((data, out))

    async def down(reader, out):
        while data := await reader.read(65536):
            out.write(data)
        out.close()

    async def serve(reader, writer):
        r, w = await asyncio.open_connection("127.0.0.1", 8787)
        await asyncio.gather(up(reader, w), down(r, writer), return_exceptions=True)

    server = await asyncio.start_server(serve, "127.0.0.1", 8788)
    drainer = asyncio.create_task(drain())
    times = []
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        began = time.monotonic()
        r, w = await asyncio.open_connection("127.0.0.1", 8788)
        w.write(b"OPTIONS /calls/game/AAAAAA HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n")
        await r.readline()
        times.append((time.monotonic() - began) * 1000)
        w.close()
        await asyncio.sleep(max(0, 0.1 - (time.monotonic() - began)))
    times.sort()
    print(f"{label}: {len(times)} pings, median {times[len(times) // 2]:.1f} ms, p99 {times[int(len(times) * 0.99)]:.1f} ms, "
          f"worst {times[-1]:.1f} ms, {sent} bytes up in {seconds:.0f} s", flush=True)
    server.close()
    drainer.cancel()


asyncio.run(main())
