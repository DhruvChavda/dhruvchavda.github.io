---
title: "Four Models, One GPU: Time-Slicing on EKS With Karpenter (and Where Karpenter Gets Confused)"
description: "Sharing A10G GPUs between models on EKS with NVIDIA time-slicing and Karpenter, and the traps: no memory isolation, phantom nodes, and a vCPU quota."
pubDate: 2026-12-16
category: ["Kubernetes", "AWS", "Platform-Engineering"]
tags: ["kubernetes", "eks", "karpenter", "gpu", "nvidia", "time-slicing", "mlops", "cost-optimization"]
draft: false
---

## TL;DR ⚡

- **Problem:** small PyTorch models were running on large multi-GPU EC2 VMs. One model used 2.5 GB of a GPU's memory and a fraction of its compute, but its share of the VM cost about **$1.70/hr**.
- **Approach:** NVIDIA's device plugin can **time-slice** a GPU, advertising one physical GPU as 4 schedulable `nvidia.com/gpu`. A label on the Karpenter NodePool turns this on for one pool only, so every other GPU pool stays one pod per GPU.
- **Result:** a seat on a shared `g5.2xlarge` costs **$0.36–0.73/hr** (four or two models per GPU), with **p50 latency around 90 ms** for two models sharing one A10G under load.
- **Trap 1:** time-slicing has **no memory isolation**. Each pod caps its own GPU memory, using an 8-line `sitecustomize.py` that needs no app changes.
- **Trap 2:** **Karpenter can't see time-slicing.** It assumes 1 GPU per node, so 4 pending pods means 4 new nodes. One such burst hit our account's 196-vCPU quota for G instances. NodePool limits and fast empty-node clean-up fixed it.
- **Trap 3:** Karpenter **can't replace a shared node on its own**. It thinks two pods need two nodes. Placeholder pods work around it.
- **Trap 4:** **not every GPU can be shared.** Two models on a T4 saturated it (p50 ~430 ms). On an A10G the same test ran 4.7× faster.

---

## The Problem: Big GPU Boxes, Small Models 💸

Our ML models started life on a few large EC2 VMs, `g5.12xlarge` (48 vCPU, 4× A10G), each running a handful of models side by side. That's simple, but it's expensive and hard to see into. Every model is tied to a box, the box is sized for its biggest tenant, and nobody knows what each model actually uses.

So before moving one to EKS, we measured. Under a load test of 6 requests/second with short test inputs, our text-scoring model used:

| Resource | Used |
|---|---|
| GPU memory | **2.5 GB of 15 GB** |
| GPU busy | 0–33% |
| CPU | ~0.3 cores |
| Memory | ~1.2 GiB |

A dedicated GPU for that is mostly idle. One quarter of a `g5.12xlarge` costs about $1.70/hr. The smallest dedicated GPU node, a `g4dn.xlarge`, is $0.58/hr and still mostly idle. The cheapest option is to **share one GPU between several models**.

## How Time-Slicing Works 🍕

The NVIDIA device plugin is the DaemonSet that tells Kubernetes how many `nvidia.com/gpu` a node has. Normally one physical GPU is one `nvidia.com/gpu`. With **time-slicing**, it advertises each physical GPU as several replicas. Pods that land on the same GPU take turns on its compute, the same way processes share a CPU.

The plugin supports **named configs**, and each node picks one with a label. That lets us share GPUs in one pool and leave the dedicated pools alone:

```yaml
# nvidia-device-plugin Helm values
config:
  map:
    default: |-
      version: v1
      flags:
        migStrategy: none
    shared: |-
      version: v1
      flags:
        migStrategy: none
      sharing:
        timeSlicing:
          # Asking for 2 slots would just mean 2 time-slices of the same GPU,
          # not more compute. Reject it so nobody is misled.
          failRequestsGreaterThanOne: true
          resources:
            - name: nvidia.com/gpu
              replicas: 4
  default: "default"
```

- A node labelled **`nvidia.com/device-plugin.config=shared`** advertises **4 × `nvidia.com/gpu`** per physical GPU. Unlabelled nodes get `default`, one per GPU.
- **Slots only limit how many pods fit.** Compute is split between whichever pods are busy: about ½ each with two busy pods, about ⅓ each with three, and up to 100% for a pod whose neighbours are idle.
- **`failRequestsGreaterThanOne`** rejects pods asking for 2+ slots. Two slots of the same GPU isn't twice the compute.

Why not MIG, which gives hard isolation? A10G and T4 GPUs don't support it.

One gotcha before any of this works: the device plugin DaemonSet only schedules onto nodes that match its affinity, which needs either Node Feature Discovery labels or **`nvidia.com/gpu.present=true`**. We don't run NFD, so the NodePool sets that label. Without it, the plugin never runs on the node and **the node never advertises a GPU at all**.

## The Shared NodePool 🧩

Here's the Karpenter NodePool for the shared pool, trimmed:

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: gpu-shared
spec:
  template:
    metadata:
      labels:
        pool: gpu-shared
        nvidia.com/gpu.present: "true"            # schedules the device plugin here
        nvidia.com/device-plugin.config: shared   # 4 slots per GPU
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: gpu
      taints:
        - key: gpu
          value: "true"
          effect: NoSchedule
      requirements:
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand"]
        - key: karpenter.k8s.aws/instance-family
          operator: In
          values: ["g5"]              # A10G only; see "Trap 4"
        - key: karpenter.k8s.aws/instance-gpu-count
          operator: In
          values: ["1"]
        - key: karpenter.k8s.aws/instance-cpu
          operator: In
          values: ["8", "16"]         # big enough for every tenant's CPU requests
  limits:
    nvidia.com/gpu: "28"
    cpu: "72"
  disruption:
    consolidationPolicy: WhenEmpty
    consolidateAfter: 5m
    budgets:
      - nodes: "100%"
        reasons: ["Empty"]
      - nodes: "1"
        reasons: ["Drifted"]
```

A pod joins the pool by selecting `pool: gpu-shared`, tolerating the taint, and requesting `nvidia.com/gpu: 1`, which is one seat.

**The instance size matters as much as the GPU.** A node only shares its GPU if it can also fit every tenant's CPU and memory requests. Our two models request 2 and 4 CPUs. On a 4-vCPU node the second pod wouldn't fit, Karpenter would launch it a node of its own, and nothing would be shared. Hence 8 or 16 vCPU only.

The `limits` and `disruption` blocks are there because of Trap 2.

The `gpu` EC2NodeClass uses Karpenter's AL2023 alias, which resolves to the NVIDIA AMI variant on GPU instances (driver and container toolkit included). We pin the AMI version, because every AMI change replaces every GPU node, and each replacement means a multi-minute model reload. We also set `instanceStorePolicy: RAID0`, so containerd and ephemeral storage use the instance's free local NVMe. That's useful when inference images are 4+ GB.

## Trap 1: No Memory Isolation 🧠

Time-slicing shares compute, but **GPU memory is one pool**. Nothing stops one model from allocating all 24 GB and crashing its neighbours with out-of-memory errors. Every pod on a shared GPU has to cap itself.

For PyTorch we use a `sitecustomize.py` baked into each image. Python imports `sitecustomize` automatically at startup, so the application needs no code changes, and the Helm chart sets the fraction:

```python
# sitecustomize.py: caps this process's PyTorch CUDA allocator at GPU_MEMORY_FRACTION.
import os

_fraction = os.environ.get("GPU_MEMORY_FRACTION")
if _fraction:
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.set_per_process_memory_fraction(float(_fraction), 0)
            _total = torch.cuda.get_device_properties(0).total_memory
            print(
                f"sitecustomize: torch CUDA memory capped at {float(_fraction):.0%} "
                f"of {_total / 2**30:.1f} GiB = {float(_fraction) * _total / 2**30:.1f} GiB",
                flush=True,
            )
    except Exception as exc:  # never block the app from starting
        print(f"sitecustomize: could not cap GPU memory: {exc!r}", flush=True)
```

On startup each pod logs its cap, which makes it easy to check:

```text
sitecustomize: torch CUDA memory capped at 50% of 22.3 GiB = 11.2 GiB
```

When a pod exceeds its cap, it gets `torch.OutOfMemoryError` itself, instead of starving its neighbour. We tested it: at a 5% cap (1.1 GiB), a 0.5 GiB allocation succeeded and a 1.5 GiB one was refused. For vLLM, use `--gpu-memory-utilization` instead.

Two rules come with it:

- **Keep the fractions on one GPU summing to about 0.9 or less.** Each process's CUDA context (~0.3–0.5 GiB) sits outside the allocator, so it isn't counted against the cap.
- **The caps are fixed, not rebalanced.** When a third model joins a GPU, lower all of them, for example from 0.5/0.5 to 0.3/0.3/0.3.

## Trap 2: Karpenter Can't See the Slices 👻

Karpenter decides how many nodes to launch from the **instance type**. A `g5.2xlarge` has 1 GPU, so as far as Karpenter knows, it fits one pod requesting `nvidia.com/gpu: 1`. It has no idea the device plugin will advertise 4 slots once the node registers.

Our very first live test showed it. Two pods went Pending, so Karpenter launched **two** GPU nodes. The first node registered with 4 slots, **both** pods landed on it, and the second node sat empty until the 5-minute empty-node timeout removed it.

That costs a few minutes of an idle node, which is harmless at that size. It isn't harmless when a rollout puts several GPU pods into Pending at once. Karpenter asked for several 8-vCPU GPU nodes simultaneously, while our old GPU VMs still held 144 vCPU, and the account hit its **196-vCPU on-demand quota for G instances**:

```text
VcpuLimitExceeded
```

Nothing else could launch a GPU instance until the phantom nodes were gone. The fix has three parts:

- **NodePool limits.** `cpu` is the real brake: it caps how much Karpenter can launch in a burst, whatever it believes about GPUs. The `nvidia.com/gpu` limit is counted from **registered** capacity, i.e. time-sliced slots, so `28` means 7 physical GPUs.
- **`consolidateAfter: 5m`** for empty nodes, so phantom nodes disappear quickly.
- **Separate disruption budgets.** Empty nodes can all go at once, but drifted nodes that are serving traffic are replaced one at a time. A budget without `reasons` also applies to empty nodes, and when several budgets are active, the most restrictive one wins. So give each reason its own budget.

## Trap 3: Replacing a Shared Node 🔄

The same blind spot shows up in reverse. When a node drifts (after an AMI bump, say), Karpenter simulates where its pods would go. It sees two pods each requesting a GPU, assumes each new instance holds one, concludes it needs **two** new nodes, and with the limits in place refuses:

```text
all available instance types exceed limits
```

So drift and consolidation can't replace a shared node by themselves. Our runbook:

1. Raise the NodePool's limits by one node.
2. Start the new node first, using **placeholder pods** that request `nvidia.com/gpu: 1`. Don't give them `kubernetes.io/hostname` affinity: Karpenter ignores pods with that affinity when it plans launches.
3. Once the new node has registered with 4 slots, delete the old NodeClaim. Its pods reschedule onto the new node.
4. Delete the placeholders and lower the limits again.

A placeholder can be as small as this:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: gpu-shared-placeholder
spec:
  replicas: 1
  selector:
    matchLabels: { app: gpu-shared-placeholder }
  template:
    metadata:
      labels: { app: gpu-shared-placeholder }
    spec:
      nodeSelector: { pool: gpu-shared }
      tolerations:
        - { key: gpu, operator: Equal, value: "true", effect: NoSchedule }
      containers:
        - name: pause
          image: registry.k8s.io/pause:3.10
          resources:
            limits: { nvidia.com/gpu: 1 }
```

It's clunky, but it's predictable, and it only comes up for planned changes.

## Trap 4: Not Every GPU Can Be Shared 🐌

We started on T4 GPUs (`g4dn`). They're cheaper, and on its own the scoring model barely touched one. Then we put **two** models on one GPU and load-tested both together: 6 requests/second each, for 5 minutes, with production-length text (~2,400 characters). Then we ran the same test on an A10G (`g5.2xlarge`):

| | T4 (`g4dn.2xlarge`) | **A10G (`g5.2xlarge`)** |
|---|---|---|
| Scoring model p50 / p90 / p99 | 425 / 445 / 450 ms | **90 / 101 / 149 ms** |
| Quality model p50 / p90 / p99 | 438 / 460 / 502 ms | **91 / 104 / 133 ms** |
| GPU busy | 45–100% | **0–49%** |
| CPU per pod (scoring / quality) | ~0.9 / ~1.9 cores | **~0.3 / ~0.3 cores** |
| Errors (both models) | 0 / 3,600 | 0 / 3,600 |
| On-demand price | $0.828/hr | $1.455/hr |

**The A10G was 4.7× faster for 1.76× the price, with half the GPU still free.** CPU dropped too: on a saturated T4, the CPU threads spun while they waited for the GPU.

Production settled it. A T4 serving the quality model at ~6 requests/second sat at 100% GPU with a **p50 of 7.5 seconds**, while the A10G next to it answered in 0.13 seconds. The shared pool is now A10G only.

The trade-off is capacity. In our region, `g5.2xlarge` regularly runs short. One launch took 11 capacity failures before it succeeded, and once neither of two AZs had any for over 30 minutes. With an A10G-only pool, a pod waits in Pending instead of falling back to a slower GPU. We allow `g5.4xlarge` as a larger fallback, and we accept the wait.

## A Bonus Win: CPU Threads 🧵

On the old VM, the quality model burned **12–18 CPU cores**. PyTorch sizes its thread pools from the CPUs it can see, and on a 48-core box that's 48 threads. A container's CPU limit doesn't change what it can see.

On EKS we pinned the threads in the chart:

```yaml
env:
  - { name: OMP_NUM_THREADS,   value: "4" }
  - { name: MKL_NUM_THREADS,   value: "4" }
  - { name: RAYON_NUM_THREADS, value: "4" }
```

At the same load, it used **~1.9 cores** and was CPU-throttled in only 19 of 3,299 scheduling periods. On the A10G it used ~0.3.

## Results 📈

- **Cost per model:** a seat on a shared `g5.2xlarge` costs **$0.36/hr** with four models on the GPU and **$0.73/hr** with two. The same model's quarter of a `g5.12xlarge` cost about **$1.70/hr**.
- **Latency:** ~90 ms p50 for two models sharing one A10G at production request sizes.
- **Correctness:** identical scores on EKS and on the old VM for the same inputs.
- **Migration:** models from three of the old GPU VMs now run in the shared pool, and one of those VMs is already stopped.

## What's Next 🔭

- **GPU metrics in Prometheus.** We don't have any yet. Next is `dcgm-exporter` with a Grafana dashboard and alerts on GPU memory and utilisation, so we can see a shared GPU filling up before latency does.
- **Smaller nodes.** On the A10G, the CPU requests (2 and 4) are now far above actual use (~0.3 each). Lowering them would let more tenants share a node.

## Checklist ✅

1. **Measure first.** If a model uses a few GB of GPU memory and a fraction of compute, it's a sharing candidate.
2. **Use named device-plugin configs** and select one with a NodePool label, so only the shared pool is time-sliced.
3. **Set `nvidia.com/gpu.present=true`** on GPU NodePools if you don't run Node Feature Discovery.
4. **Cap GPU memory in every shared pod** (`set_per_process_memory_fraction`, or vLLM's `--gpu-memory-utilization`), with the sum at or below ~0.9.
5. **Size nodes for the CPU and memory of all tenants**, not just the GPU.
6. **Give the NodePool a CPU limit** and fast empty-node consolidation. Karpenter will over-launch.
7. **Keep a runbook for replacing shared nodes.** Karpenter won't do it for you.
8. **Load-test the GPU with real request sizes and every tenant at once.** The cheapest GPU isn't the cheapest if it's saturated.
9. **Pin `OMP_NUM_THREADS`** (and friends). Containers don't stop PyTorch from seeing every host core.
