<!-- #451 visuals v2: R1, R2, R3 -->
# Batch 1: publish 180, reject 95, not checked 25. Nothing has changed yet.

Checked 21 Dec 2026. The 300 newest waiting jobs. All names on this page are made up.

| To decide, reply with one line | What happens |
|---|---|
| `Approve batch 1` | Publishes all 180 and rejects all 95 |
| `Approve batch 1 without 4, 9` | Leaves jobs 4 and 9 waiting, does the rest |
| `Decline batch 1` | Changes nothing |

## By job system

| Job system | Jobs | Publish | Reject | Not checked |
|---|---:|---:|---:|---:|
| Ashby | 120 | 82 | 38 | 0 |
| Greenhouse | 95 | 61 | 34 | 0 |
| Lever | 40 | 25 | 15 | 0 |
| Workable | 14 | 9 | 5 | 0 |
| SmartRecruiters | 6 | 3 | 3 | 0 |
| Workday | 25 | 0 | 0 | 25 |
| **Total** | **300** | **180** | **95** | **25** |

## Why 95 jobs are rejected

| Why it is rejected | Jobs | Example |
|---|---:|---|
| Closed | 71 | The page says the job is no longer open |
| Not a public job page | 11 | The link opens a list of all jobs, not one job |
| Link not safe | 4 | The address holds a person’s email. Link not shown |
| Company or role does not match | 9 | Reported as “Data Engineer”, the page says “Data Analyst” |
| **Total** | **95** |  |

## Not checked

Not checked: Workday refused automated checks. These jobs stay in the queue.

## 20 random jobs of the 180

| No. | Role | Company | Job system | Job page |
|---:|---|---|---|---|
| 4 | Senior Backend Engineer | Northwind Labs | Ashby | [Open job page](https://careers.example.com/northwind-labs/1004) |
| 9 | Frontend Engineer | Bluepeak | Greenhouse | [Open job page](https://careers.example.com/bluepeak/1009) |
| 17 | Data Engineer | Larkspur | Ashby | [Open job page](https://careers.example.com/larkspur/1017) |
| 23 | Platform Engineer | Tidewater | Lever | [Open job page](https://careers.example.com/tidewater/1023) |
| 31 | Product Designer | Copperline | Greenhouse | [Open job page](https://careers.example.com/copperline/1031) |
| 42 | Mobile Engineer, iOS | Fernhill | Ashby | [Open job page](https://careers.example.com/fernhill/1042) |
| 48 | Security Engineer | Marlowe | Workable | [Open job page](https://careers.example.com/marlowe/1048) |
| 56 | Senior Backend Engineer | Quillstone | Ashby | [Open job page](https://careers.example.com/quillstone/1056) |
| 63 | Frontend Engineer | Oakhurst | Greenhouse | [Open job page](https://careers.example.com/oakhurst/1063) |
| 77 | Data Engineer | Driftwood | Ashby | [Open job page](https://careers.example.com/driftwood/1077) |
| 85 | Platform Engineer | Silverline | Lever | [Open job page](https://careers.example.com/silverline/1085) |
| 92 | Product Designer | Brightwater | Greenhouse | [Open job page](https://careers.example.com/brightwater/1092) |
| 101 | Mobile Engineer, iOS | Maplecrest | Ashby | [Open job page](https://careers.example.com/maplecrest/1101) |
| 110 | Security Engineer | Stonebridge | Workable | [Open job page](https://careers.example.com/stonebridge/1110) |
| 118 | Senior Backend Engineer | Riverton | Ashby | [Open job page](https://careers.example.com/riverton/1118) |
| 129 | Frontend Engineer | Lanternworks | Greenhouse | [Open job page](https://careers.example.com/lanternworks/1129) |
| 137 | Data Engineer | Pinegrove | Ashby | [Open job page](https://careers.example.com/pinegrove/1137) |
| 149 | Platform Engineer | Harborview | Lever | [Open job page](https://careers.example.com/harborview/1149) |
| 162 | Product Designer | Sunfield | Greenhouse | [Open job page](https://careers.example.com/sunfield/1162) |
| 175 | Mobile Engineer, iOS | Cedar and Co | Ashby | [Open job page](https://careers.example.com/cedar-and-co/1175) |

## What will change

| Jobs | Now | After approval |
|---|---|---|
| 180 jobs | Waiting | Published |
| 95 jobs | Waiting | Rejected |
| 25 jobs | Waiting | Waiting (no change) |

Only jobs that are still waiting are changed. A job that changed since the check is skipped.

## Way back

The 180 job IDs are saved. Reply `Undo batch 1` to set all published jobs back to rejected, or `Reject 42` for one job.

A wrongly rejected job can be set back to waiting. Reply `Recheck` and its number, for example `Recheck 213`.

Nothing is deleted. The job board follows within about an hour.
