# Training resources and limits

Describe your resources and limits in your own words. The planner reads this file every round,
together with the usage recorded by the workflow. Edit it at any time; the next round uses the new text.

## SSH server
- Host / GPU: (e.g. gpu-1, 1× A100 40GB, shared)
- When it may be used: (e.g. 22:00–07:00 on weekdays, all day on weekends)
- Limits: (e.g. at most 2 concurrent jobs, each at most 6 hours)

## Kaggle
- Limits: (e.g. at most 30 GPU hours per week, keep 5 hours in reserve for the final week)
- Concurrent sessions: (e.g. at most 2)

## Colab
- When to use it: (e.g. only when a bigger GPU is needed or SSH/Kaggle are unavailable)
- Colab runs are done by me: the agents stop and give me the notebook.

## Local storage
- Retention: (e.g. keep the weights of the best 3 rounds only)

## Other
- Anything else the planner should know (e.g. budget, days you cannot watch the runs).

(Numbers the workflow itself uses are in workflow.json, e.g. proposalsPerRound: how many experiments each round runs, one after another;
maxResourceWaitHours: how long a training may wait for busy GPUs before asking you. The scout reads the discussions once at the start of each round.)
