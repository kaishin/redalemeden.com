---
title: "Announcing xbridge"
description: "xbridge is a command-line tool that controls Xcode through Apple's MCP bridge, using one connection for all your commands and coding agents."
audience: "Apple platform developers using AI coding agents"
tags:
  - Announcement
  - Apple
  - AI
  - Programming
pubDate: 2026-12-31
---

[xbridge](https://4rays.net/xbridge) is a command-line tool that agents can use to control Xcode through Apple's official MCP bridge in order to build, run, and test Apple platform projects without resorting to other CLI tools. I've been dogfooding it since mid-April 2026, and a proper introduction is overdue.

## Why not MCP?

Apple made available an MCP server starting with Xcode 26.3, but MCP, in its current implementation at least, bloats LLM context and doesn't scale particularly well when you work with different tech stacks requiring different tools and setups.

In addition, if you happen to use multiple harnesses, Xcode will ask for permission for each one of them.

xbridge runs a small daemon that starts on first use and keeps a single long-lived connection to the bridge, while the CLI talks to it over a local socket. Xcode sees the same client every time, whether the command came from Claude Code, OpenCode, or Pi.

## Getting Started

Install xbridge using Homebrew:

```sh
brew tap 4rays/tap
brew install xbridge
```

You also need to turn on MCP in Xcode, under _Settings > Intelligence > Model Context Protocol_.

To get your agent up to speed, tell it to run `xbridge skill`. This prints the instructions that ship with the version you have installed. I've [already made my case](/blog/2026/stop-installing-remote-agent-skills/) against installing remote skills, and I'd rather not add to the pile.

Then ask your agent to use xbridge to build and inspect your projects. In practice, it looks like this:

```sh
xbridge list-workspaces
xbridge --workspace workspace1 build
xbridge --workspace workspace1 issues
```

The first command lists the open workspaces and their identifiers. If you only have one open, you can skip it and drop the `--workspace` flag altogether.

Running the app on a specific simulator looks like this:

```sh
xbridge --workspace workspace1 run --device "iPhone 18 Pro"
```

There are also commands for reading the console, talking to `lldb`, and searching Apple's documentation. For bridge tools that don't have a command of their own, `xbridge call` takes a tool name and some JSON.

## Permission Prompts

xbridge reduces the number of permission prompts, but it doesn't get rid of them. Xcode 27 approves xbridge and each project separately. Furthermore, each git worktree needs its own approval since it's considered a separate project. You can approve projects indefinitely with `--always`. The same goes for xbridge itself if you use the Homebrew version. If you build it yourself, you will have to approve xbridge again every 24 hours.

xbridge never approves itself either. `xbridge status --fix` shows you what's pending and how to approve it, but running the approval command, `sudo xcrun mcp-server approve`, is up to you. That's also where `--always` goes.

Sharing one identity also means sharing its access. Once the daemon is approved, anything running under your user account can go through it, so Xcode can no longer tell your agents apart. I'm fine with that tradeoff on my own machine, but you should know about it before making an approval durable.

To wrap up, the source code is [on GitHub](https://github.com/4rays/xbridge). If you give it a try and something breaks, feel free to [open an issue](https://github.com/4rays/xbridge/issues) and let me know.
