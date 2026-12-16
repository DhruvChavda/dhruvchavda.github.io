---
title: "No Alerts, No Crashes, 389 Missing Segments: How Apache Druid Silently Returned Partial Data"
description: "Every Druid pod was healthy, no alert fired, and for three days queries quietly returned partial results. How full historicals hid 389 segments."
pubDate: 2026-12-16
category: ["Kubernetes", "AWS", "DevOps"]
tags: ["druid", "kubernetes", "eks", "incident", "capacity-planning", "prometheus", "alerting", "sre"]
draft: false
---

## TL;DR ⚡

- **Symptom:** the Druid console showed datasources at **34–94% available**. Every pod was `Running` with 0 restarts, and no alert had fired.
- **Impact:** for about three days, queries on 6 of 8 datasources returned **silently incomplete results**. Druid doesn't error on missing segments. It answers with whatever is loaded.
- **Root cause:** no retention rules, so every segment was kept forever at 2 replicas. The historicals' segment cache filled **to the byte** (839.97 of 840 GiB). The coordinator then stopped assigning segments, and because it never tried, **it never logged a failure**.
- **Why then:** three months earlier, a clean-up had cut capacity by 25% (8 → 6 historicals) to save vCPU the historicals weren't even using. Normal growth filled the smaller ceiling, and a one-off batch backfill added 68.7 GiB in 12 hours.
- **Fix:** grow each volume 150 → 300 GiB, raise the cache limit 140 → 260 GiB, and cut CPU requests 5 → 2. Unavailable segments went from **389 to 0 in about 30 minutes**.
- **Lessons:** alert on `druid_segment_usedpercent`, set retention rules, and check real utilisation before scaling anything stateful, up or down.

---

## "Why Is This Datasource 34% Available?" 🤔

Nobody was paged. Someone opened the Druid web console and saw this on the Datasources tab:

```text
93.8% available
76.9% available
34.3% available
... and long "segments to load" queues
```

My first thought was a crash. Two months earlier a historical had died with a SIGSEGV after its JVM heap plus direct memory over-committed the pod's memory limit. But the pods told a different story:

```bash
kubectl get pods -n druid | grep druid
```

```text
druid-cluster-historicals-0    1/1   Running   0   11d
druid-cluster-historicals-1    1/1   Running   0   11d
...  (6 historicals, 3 brokers, 2 coordinators, 2 routers: all 0 restarts)
```

Nothing had crashed. Everything was healthy, and data was still missing.

## How Druid Serves a Query (the 60-second version) 🧭

To see how data goes missing without anything failing, you need four pieces:

1. **Ingestion** writes immutable **segments** to deep storage (S3 for us). Deep storage is the durable copy.
2. **Historicals** download segments onto local disk, the **segment cache**, and memory-map them to answer queries. Each historical has a ceiling, `druid.server.maxSize`.
3. The **coordinator** decides which historical loads which segment, following **load rules**: how long to keep data and how many replicas. With no rules set, Druid's default is `loadForever` with 2 replicas.
4. **Brokers** fan each query out to the historicals holding the relevant segments, then merge the results.

The important part is step 4. **If a segment isn't loaded on any historical, the broker leaves it out.** The query still succeeds, with fewer rows. Nobody downstream gets a signal that data is missing.

## Following the Disk 🔍

With crashes ruled out, the next question was disk. Every historical was nearly full:

```bash
for i in 0 1 2 3 4 5; do
  kubectl exec -n druid druid-cluster-historicals-$i -- df -h /var/druid
done
```

```text
/dev/nvme1n1   146.6G   141.1G   5.5G   96%   /var/druid
/dev/nvme1n1   146.6G   141.5G   5.1G   97%   /var/druid
/dev/nvme1n1   146.6G   141.0G   5.5G   96%   /var/druid
/dev/nvme1n1   146.6G   142.4G   4.2G   97%   /var/druid
/dev/nvme1n1   146.6G   141.2G   5.4G   96%   /var/druid
/dev/nvme1n1   146.6G   141.4G   5.1G   96%   /var/druid
```

It was all real segments, not junk: 141 GiB of `segment-cache` and about 600 segment directories on the pod I checked. The configured limit explained the number:

```properties
druid.segmentCache.locations=[{"path":"/var/druid/segment-cache","maxSize":150323855360}]
druid.server.maxSize=150323855360        # 140.0 GiB
```

Six historicals × 140 GiB = **840 GiB** of cluster capacity.

The coordinator API would have answered the rest directly, but it returned 401: the credentials in our runbook were out of date. The Druid image doesn't include `curl` either. So I rebuilt the picture from the metrics we already scraped into Prometheus:

```promql
sum(druid_segment_used) / 1024^3                 # → 839.97 GiB, 99.997% of 840
sum by (pod) (druid_segment_usedpercent) * 100   # → 100.00 on all six
```

Then demand. The coordinator reports the total size of every segment that *should* be loaded, whether or not it is:

```promql
sum(druid_segment_size) / 1024^3                 # → 556.4 GiB, before replication
```

| | GiB |
|---|---|
| Segment data that should be loaded | 556.4 |
| **Required at 2 replicas** | **1,112.9** |
| Capacity | 840.0 |
| **Short by** | **272.9** |

## The Smoking Gun: an Empty Queue 🔫

This was the number that explained everything:

```promql
sum(druid_segment_loadqueue_count)                         # → 0
sum by (dataSource) (druid_segment_unavailable_count)      # → 389
sum by (dataSource) (druid_segment_underreplicated_count)  # → 336
```

**389 segments unavailable, and zero queued for loading.**

The coordinator wasn't slowly working through a backlog. On each run it looked for a historical with room, found none, and didn't queue anything. Nothing was attempted, so nothing failed, and nothing was logged. That's why the problem was stable instead of healing itself, and why the logs were clean.

## Wrong Turns 🌀

| # | What I thought | Why it looked right | What was actually true |
|---|---|---|---|
| 1 | A crash or OOM, like two months earlier | We had a recent precedent | 0 restarts, 11 days uptime |
| 2 | "Loading is fine: there are no errors" | Grepping the coordinator logs for assignment or capacity errors returned nothing | A full cluster produces **silence**. The coordinator never attempts the assignment, so it never logs a failure. |
| 3 | The logs would show *something* | They were busy | Two unrelated messages repeated every minute: an `ERROR` about a peon "discovered but existed already" and a `WARN` about skipping compaction on a tiny datasource. Noise crowded out signal. |
| 4 | Capacity is fine | The console's "Replicated size" column summed to ~695 GiB, under 840 | That column only counts **loaded** segments. The true requirement was 1,113 GiB. |
| 5 | Scale historicals from 6 to 10 | More disk spread over more nodes | The historicals used **10–12 millicores** of a 5-CPU request, and their nodes had ~42 GiB of idle RAM each. Growing the existing disks cost about 1/20th as much. |

Number 5 never shipped: I corrected it before anything was applied. It's still the one I learned the most from. **Check what a pod actually uses before you decide a resource is the constraint.**

## Why Now? A Fuse Lit Three Months Earlier 🧨

This wasn't sudden. It was set up in June and went off in September, in three layers.

**1. Capacity was cut by 25%.** In June, as part of a clean-up to free vCPU under the account's quota, the historicals went from 8 to 6:

| Date | Historicals | `maxSize` each | Cluster capacity |
|---|---|---|---|
| early May | 8 | 91.4 GiB | 731 GiB |
| mid May | 8 | 140 GiB | **1,120 GiB** |
| June | **6** | 140 GiB | **840 GiB** (−280 GiB) |

**With 8 historicals, the September requirement of 1,113 GiB would still have fit (99.4% full).** The irony: the historicals each used ~10–12 millicores, so removing two freed almost no real compute and gave up 280 GiB of capacity.

**2. Growth filled the smaller ceiling.** With no retention rules, replicated data grew by about 13.6 GiB a day. Utilisation climbed from 87% at the end of August and pinned at **100.00% on all six historicals** on a Sunday morning.

**3. A one-off backfill finished the job.** Two days later, 68.7 GiB landed in a single 12-hour window across four datasources. Breaking that window down by task type identified it:

```promql
sum by (taskType) (increase(druid_task_success_count_total[12h]))
```

| Task type | That 12h window | Every other 12h window |
|---|---|---|
| `index_parallel` | **5** | **0** |
| `single_phase_sub_task` | **40** | **0** |
| `compact` | 23 | 0–8 |
| `index_kafka` | 59 | 59–68 (flat) |

`index_parallel` and its sub-tasks are **batch** ingestion, and they were zero in every other window we had data for. Streaming ingestion (`index_kafka`) was flat. So this was a one-off reindex or backfill, not organic growth.

Who ran it is still unknown. Druid cleans up finished task pods after 6 hours (`druid.indexer.runner.taskCleanupDelay=PT6H`), and the coordinator logs had already rotated. A 12-hour-old batch job was untraceable.

**Why it felt like a cliff rather than a slope:** Druid has no graceful degradation at the capacity boundary. At 99% everything works: segments load and queries are complete. At 100% the coordinator can place nothing and stops queuing entirely. And with **no alert on any `druid_segment_*` metric**, there was no warning while it climbed. An alert at 85% would have fired well before anything went missing.

## The Fix 🔧

We had two options: add historicals, or grow the ones we had.

Adding four historicals would have reserved 20 more vCPU for pods using ~0.05 vCPU between them, cost four more `r6a.2xlarge` nodes, and still left ~42 GiB of RAM idle on each. Growing the existing volumes restored the same capacity for about 1/20th of the cost. It also undid the June cut without taking back the vCPU that change had freed.

**1. Grow the volumes through the operator.** Our StorageClass is `gp3` with `allowVolumeExpansion: true`, and the EBS CSI driver resizes online:

```yaml
spec:
  scalePvcSts: true          # let druid-operator expand the StatefulSet's PVCs
  nodes:
    historicals:
      volumeClaimTemplates:
        - spec:
            resources:
              requests:
                storage: 300Gi   # was 150Gi
```

**2. Raise the cache ceiling, with real headroom this time.** The old 140 GiB `maxSize` was **96%** of a 146.6 GiB volume. That same volume also holds `druid.processing.tmpDir` and up to 5 GiB of groupBy spill, so a heavy query could hit "no space left on device" on its own. The new value is 260 GiB of ~293 GiB usable, about 89%:

```properties
druid.segmentCache.locations=[{"path":"/var/druid/segment-cache","maxSize":279172874240}]
druid.server.maxSize=279172874240        # 260 GiB, was 140 GiB
```

**3. Right-size the pods.** This freed 18 vCPU of reservations across the six historicals:

```yaml
resources:
  requests: { memory: "20Gi", cpu: "2" }   # was 18Gi / 5
  limits:   { memory: "25Gi", cpu: "5" }   # was 20Gi / 5
```

**4. Apply in two phases.**

> ⚠️ **Don't apply all of this at once.** If `maxSize` goes up while the volumes are still 150 GiB, Druid will happily load segments past the physical disk and hit ENOSPC. Grow the volumes first, check `df` inside **every** pod, and only then raise `maxSize`.

New capacity: 6 × 260 = **1,560 GiB**.

## Three Surprises During the Rollout 😬

**`scalePvcSts` is not restart-free.** The operator logged that it had detected a change in the VolumeClaimTemplate sizes, patched all six PVCs, then deleted the StatefulSet (orphaning its pods) and recreated it. That rolled all six historicals at about 2.5 minutes each. Expect two scary-looking but harmless operator errors during the swap: one saying StatefulSet fields other than `replicas` can't be updated, then a "not found". It sorted itself out in the same reconcile. The filesystem resize itself was fully online (146.6G → 294.2G).

**`kubectl get pvc` lags.** Its CAPACITY column shows `status.capacity`, which read 150Gi for a minute or two after the patch. Compare `spec.resources.requests.storage` with `status.capacity`, or run `aws ec2 describe-volumes-modifications`: a state of `optimizing` means the new size is already usable.

**The apply shipped changes nobody had applied yet.** The live cluster had drifted from git: broker memory changes committed in July had never been applied. Our apply applied them, which **rolled all three brokers**, the only path for queries. They recovered in about 3 minutes, but it wasn't planned. Now I run `kubectl diff -f druid-cluster.yaml` as its own step and read the output before applying.

## Verification ✅

| Metric | Before | After |
|---|---|---|
| `sum(druid_segment_unavailable_count)` | **389** | **0** |
| `sum(druid_segment_underreplicated_count)` | **336** | **0** |
| `druid_segment_usedpercent` per historical | 100.00% on all six | **48–69%** |
| `sum(druid_segment_loadqueue_count)` | 0 (stuck) | 0 → 168 → 42 → 17, draining |
| Cluster capacity | 840 GiB | **1,560 GiB** |
| `df /var/druid` | 96–97% | **48–56%** |

The moment it turned was visible in the load queue. A few minutes after phase 2, the first restarted historical reported 54% instead of 100%, and the queue jumped from 0 to 168: the coordinator had started assigning again.

One unexpected finding: during the rollout, the total size of segments that should be loaded **fell from 556 to 436 GiB**. The most likely explanation is that the backfill created overlapping segments that were later superseded and marked unused. That's inferred, not confirmed, and it's on the follow-up list because it changes the forecast.

Either way, the headroom is about 688 GiB, or **~50 days** at current growth. Bigger disks bought time. They didn't fix anything.

## What We're Changing 🛡️

**Retention rules: the actual fix.** Today everything is `loadForever` at 2 replicas. The proposal, pending agreement on how far back the product needs to query:

```json
[
  { "type": "loadByPeriod", "period": "P30D",  "tieredReplicants": { "_default_tier": 2 } },
  { "type": "loadByPeriod", "period": "P180D", "tieredReplicants": { "_default_tier": 1 } },
  { "type": "dropForever" }
]
```

The last 30 days stay at 2 replicas, up to 6 months at 1, and older data comes off the historicals. It stays in deep storage, so it can be reloaded if someone needs it.

**Alerts on metrics we were already scraping.** Note that `druid_segment_usedpercent` is a fraction from 0 to 1:

```yaml
- alert: DruidHistoricalCacheFilling
  expr: max by (pod) (druid_segment_usedpercent) > 0.85
  for: 30m
- alert: DruidHistoricalCacheFull
  expr: max by (pod) (druid_segment_usedpercent) > 0.95
  for: 15m
- alert: DruidSegmentsUnavailable
  expr: sum(druid_segment_unavailable_count) > 0
  for: 15m
- alert: DruidSegmentsUnderreplicated
  expr: sum(druid_segment_underreplicated_count) > 0
  for: 1h
```

**The rest of the list:**

- Keep `maxSize` at or below **90%** of the usable volume wherever temp files and spill share the mount.
- Keep task history longer than 6 hours, or ship it to Loki, so batch jobs can be traced after the fact.
- Before scaling down any stateful, capacity-bound component, check capacity, not just CPU.
- Keep the runbook's API credentials current, and silence the per-minute log noise so real errors stand out.

## Takeaways 💡

- **A full cache fails quietly.** Druid doesn't error on missing segments, and the coordinator doesn't log what it never attempts. For analytics, quiet is the worst failure mode: dashboards keep drawing, just with less data.
- **An empty load queue can be bad news.** Zero queued while segments are unavailable means "nowhere to put them", not "all caught up".
- **Read the authoritative metric.** The console's size column counts loaded segments only. `druid_segment_size` counts what *should* be loaded.
- **Scale on real usage.** The historicals reserved 5 CPU and used 0.01. Removing two of them saved nothing real and cost 280 GiB of capacity.
- **Separate `kubectl diff` from `kubectl apply`.** Our fix shipped two-month-old drift along with it.
