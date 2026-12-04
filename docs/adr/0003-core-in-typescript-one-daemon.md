# The core is TypeScript with one daemon per machine

The old hive was ~18k lines of bash and PowerShell run as dozens of `screen` sessions, per-repo watchdogs and
per-daemon supervisors, with about 500 places that discarded errors (#320 audit). The rebuilt core is TypeScript on
Node, the same toolchain the hub already uses, so one code base runs on macOS, Linux and Windows and shares types
with the hub. Each machine runs one daemon started by its boot entry, and every other hive process is that daemon's
child. All I/O goes through an injected layer that returns typed results, so every module is tested with fakes and
no failure can be dropped. We rejected fixing the bash in place: the audit found that patching symptoms had already
failed over 360 commits.
