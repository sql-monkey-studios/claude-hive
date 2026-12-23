extends SceneTree
## Runs every test_* method of every test_*.gd beside it and quits with 1 when a check failed. CALL_RECORDER_TEST_ONLY=<part of
## a name> runs only the matching tests.


func _initialize() -> void:
	_run.call_deferred()


func _run() -> void:
	var only := OS.get_environment("CALL_RECORDER_TEST_ONLY")
	var checks := 0
	var failures := 0
	var files: Array = Array(DirAccess.get_files_at("res://")).filter(func(f: String) -> bool: return f.begins_with("test_") and f.ends_with(".gd"))
	files.sort()
	for file: String in files:
		var script: GDScript = load("res://" + file)
		if not script.can_instantiate():
			failures += 1
			print("FAIL ", file, " does not load")
			continue
		for method: Dictionary in script.get_script_method_list():
			var name: String = method.name
			if not name.begins_with("test_") or (only != "" and not name.contains(only)):
				continue
			var test: Object = script.new()
			test.tree = self
			print("-- ", file.get_basename(), ": ", name.trim_prefix("test_").replace("_", " "))
			await test.call(name)
			test.cleanup()
			checks += test.checks
			failures += test.failures
			if test.checks == 0:
				failures += 1
				print("FAIL no check ran")
	if checks == 0:
		failures += 1
	print("CHECKS ", "FAILED" if failures else "PASSED", " (", checks, " checks, ", failures, " failed)")
	quit(1 if failures else 0)
