# What people decide lives in git; what machines report lives in the hub

A hive's state is split by who produces it. What a person decides goes in the config repo and is committed through
the hub: the project list and its order, TM succession order, limits, pauses and ticket-maker modes. What machines
report or decide among themselves goes in the hub's database: the current TM, beacons, liveness, usage and who works
what. Before this, the TM role lived in a file per repo on each machine; the #320 audit found pickfight's copy naming
an account as TM 17.8 days after it stopped. Reports change every minute and would flood git, and decisions must
survive a lost hub database. When the hub is unreachable, machines keep their last known roles and never elect a TM
on their own. (Grill rounds 8 and 9.)
