extends "res://t.gd"
## The addon as a game installs it: an autoload named CallRecorder (tests/project.godot).


func test_it_loads_as_the_autoload_a_game_adds() -> void:
	var autoload: Node = tree.root.get_node_or_null("CallRecorder")
	check("the autoload is there", autoload != null)
	check("and it is the recorder, with nothing consented", autoload != null and autoload.has_method("call_confirmed") and not autoload.consented())
