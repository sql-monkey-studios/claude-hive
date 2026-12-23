extends RefCounted
## One folder for each running game, so that two copies on one computer never touch each other's files. A game refreshes the
## stamp in its folder every minute; a folder left for an hour is what a crash left behind.

const STAMP := "alive"
const STALE_MS := 60 * 60 * 1000


## Makes this game's folder under `root`, and deletes the stale ones.
static func open(root: String, now_ms: int) -> String:
	DirAccess.make_dir_recursive_absolute(root)
	for name in DirAccess.get_directories_at(root):
		var folder := root.path_join(name)
		if now_ms - _last_touched(folder) > STALE_MS:
			remove(folder)
	var own := root.path_join(Crypto.new().generate_random_bytes(8).hex_encode())
	DirAccess.make_dir_recursive_absolute(own)
	touch(own, now_ms)
	return own


static func touch(folder: String, now_ms: int) -> void:
	var file := FileAccess.open(folder.path_join(STAMP), FileAccess.WRITE)
	if file:
		file.store_string(str(now_ms))


static func remove(folder: String) -> void:
	if not DirAccess.dir_exists_absolute(folder):
		return
	for f in DirAccess.get_files_at(folder):
		DirAccess.remove_absolute(folder.path_join(f))
	for d in DirAccess.get_directories_at(folder):
		remove(folder.path_join(d))
	DirAccess.remove_absolute(folder)


# The stamp; without one (a crash before it was written), the newest file.
static func _last_touched(folder: String) -> int:
	var stamp := FileAccess.get_file_as_string(folder.path_join(STAMP))
	if stamp.is_valid_int():
		return int(stamp)
	var newest := 0
	for f in DirAccess.get_files_at(folder):
		newest = maxi(newest, int(FileAccess.get_modified_time(folder.path_join(f))) * 1000)
	for d in DirAccess.get_directories_at(folder):
		newest = maxi(newest, _last_touched(folder.path_join(d)))
	return newest
