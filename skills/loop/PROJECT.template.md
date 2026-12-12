# Project adapter for the loop

goal: <what gets better, in one line>
metrics: <main metric and how it is computed>
guards: <what must not get worse>
base: <path of the thing being improved>
variant: <how a variant is made: copy of base + one change, where>
measure: <command(s) to measure a variant; where raw results go>
metric_name: <machine name of the primary metric, one token>
measure_parse: <JSON key/path in the measure output holding metric_name, or judged>
direction: <minimize|maximize>
accept: <default accept rule>
judgement: allowed
rollout: <how accepted changes reach base and live; backup location>
rollback: <command>
limits: <budgets, forbidden actions, what needs the human>
busy: <shell command printing the number of running measurements, 0 = idle>
