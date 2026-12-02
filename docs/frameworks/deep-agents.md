# LangChain Deep Agents

`ComputeSDKSandbox` is a [Deep Agents](https://docs.langchain.com/oss/python/deepagents/overview)
sandbox backend. The agent's shell and filesystem tools (`execute`, `read_file`,
`write_file`, `edit_file`, `ls`, `glob`, `grep`) run in a ComputeSDK sandbox, on
whichever provider you pick or the platform routes to. It ships in the
[`computesdk`](https://pypi.org/project/computesdk/) Python package and passes
LangChain's standard sandbox integration tests.

## Install

Requires Python 3.11 or later.

```bash
pip install "computesdk[deepagents]"
export COMPUTESDK_API_KEY=...
```

Create an API key at [platform.computesdk.com](https://platform.computesdk.com).
The backend also reads `COMPUTE_API_KEY`, or pass `api_key=` to `create()`.

## Run an agent in a sandbox

```python
from deepagents import create_deep_agent
from computesdk.deepagents import ComputeSDKSandbox

with ComputeSDKSandbox.create(provider="e2b", timeout=900) as backend:
    agent = create_deep_agent(model="anthropic:claude-sonnet-5-5", backend=backend)
    result = agent.invoke(
        {"messages": [{"role": "user", "content": "Write and run a script that prints the kernel version"}]}
    )
    print(result["messages"][-1].content)
```

`create()` starts a sandbox and waits until it is running. Leaving the `with`
block destroys it. Without a `with` block, call `backend.destroy()` when done.

You can also call the backend directly:

```python
with ComputeSDKSandbox.create() as backend:
    print(backend.execute("python3 --version").output)
    backend.upload_files([("/tmp/data.csv", b"a,b\n1,2\n")])
    print(backend.download_files(["/tmp/data.csv"])[0].content)
```

Async agents work too: the backend implements `aexecute`, `aupload_files`,
`adownload_files` and the other async methods.

## Choose a provider

`create()` takes the same options as `compute.sandbox.create()` in the Python SDK:

| Option | Effect |
| --- | --- |
| *(none)* | The platform routes to its default provider. |
| `provider="daytona"` | Pin one provider. Add `credential_source="byok"` to use your own provider key, or `"house"` for ComputeSDK's. |
| `provider_order=["e2b", "modal"]` | Try providers in order. |
| `size`, `image`, `timeout`, `env` | Sandbox size, image, lifetime in seconds, and environment variables for every command. |

See [Routing and provider selection](../guides/routing.md) for how the platform
picks a provider, and [Sandbox providers](../providers/README.md) for the list.

## Reuse a running sandbox

`attach()` wraps a sandbox that already exists, such as one created with the CLI
or by an earlier run. It leaves the sandbox running when the `with` block exits.

```python
with ComputeSDKSandbox.attach("<sandbox-id>") as backend:
    agent = create_deep_agent(model="anthropic:claude-sonnet-5-5", backend=backend)
```

`backend.id` is the sandbox ID to pass to a later `attach()`.

## Limits

- Each command can run for up to 290 seconds. A command that runs longer returns
  exit code 124. Start long jobs in the background (`nohup ... &`) and poll them.
- A sandbox bills until it is destroyed or its `timeout` expires. Use a `with`
  block or call `destroy()`.

Source: [computesdk/computesdk-py](https://github.com/computesdk/computesdk-py).
