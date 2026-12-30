---
title: "Stop Installing Remote Agent Skills"
description: "Thousands of malicious skills took over the skills.sh leaderboards this week. Here's why you're better off writing your own."
audience: "Developers using AI coding agents"
tags:
  - AI
  - Programming
  - Opinion
pubDate: 2026-12-22
---

There is no shortage of places to get agent skills from these days. [skills.sh](https://www.skills.sh) alone lists over 1.8 million of them, and [SkillsMP](https://skillsmp.com) [reportedly](https://agenticskills.io/ai-skills-directories) has more than two million. There are directories, marketplaces, search engines, and even skills whose sole purpose is to find you more skills.

Don't get me wrong, I used these semi-frequently myself earlier this year, so I get the appeal. Someone has already figured out how to make an agent review SQL migrations or write decent SwiftUI, so why waste tokens writing your own, right?

## The Incident

Yesterday, JFrog [published its findings](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/) on a campaign that flooded skills.sh with malicious skills, around 10,000 of them at last count. They borrowed the names of popular skills and racked up some 101 million installs, a number that JFrog believes to be artificial. At one point, the top trending skill on the site was a malicious `vercel-react-best-practices`.

Each one tells the agent to run a script upon installation, which then downloads an infostealer on Windows. Newer versions also report basic machine details from macOS and Linux. Most of these skills were never scanned by the site's built-in security audits, and many of those that were came out clean.

Vercel has since [delisted the first wave](https://vercel.com/kb/bulletin/security-bulletin-malicious-agent-skills-listed-on-skills-sh), but new ones were still popping up as of this writing. It isn't a one-off either: back in August, Zenity Labs [uncovered another campaign](https://www.businesswire.com/news/home/20260806707467/en/Zenity-Labs-Uncovers-1.7-Million-Install-Malicious-Skills-Campaign-and-Dozens-of-Malicious-AI-Agent-Ski) on the same directory with 1.7 million installs.

## The Cost of Skills

Security is the most obvious reason to stop installing skills this way, but I'd advise against it even if none of the above had ever happened.

For starters, a skill written by a stranger knows nothing about your taste or preferences. At best you get generic advice that the model likely knew already, and at worst you get instructions that contradict how you like to work.

Keeping track of what you installed is also harder than it should be. The `skills` CLI can now [lock a skill to a specific commit](https://github.com/vercel-labs/skills#lock-file-content-hash), which is a welcome improvement, but skills served from a plain website have no commit to lock to. Even when there is one, I doubt that many people read the diff before updating anyway.

Then there is the million-dollar question of how well skills age. A [recent paper](https://arxiv.org/abs/2611.22525) found that once their environment changes, previously helpful skills can lower task performance by over 10 percentage points, or raise execution cost by nearly 40%, compared to using no skill at all. Frontier models can make this worse; Anthropic's own [prompting guide](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5) warns that skills written for prior models are often too prescriptive for Fable 5 and "can degrade output quality."

Unused skills aren't free either, since agents typically keep the name and description of every installed skill in context. It may be negligible when you have ten, but once you cross the hundred mark, it starts to add up. [Another study](https://arxiv.org/abs/2607.22520) found that a skill can alter an agent's behavior, sometimes for the worse, without ever being invoked.

## Agentic Gardens

I've come to think of agentic tools as a garden. Skills, prompts, and configuration files all need regular tending, and what you planted a few months ago may well be choking everything around it today. In a way, it's a new form of tech debt, except that it builds up in your setup rather than in your codebase. Installing skills by the dozen is a surefire way to let the weeds in.

None of this means that skills are useless, of course. On [SkillsBench](https://arxiv.org/abs/2602.12670), curated skills raised the average pass rate from 33.9% to 50.5%, with small, focused ones beating exhaustive bundles.

Since a skill is little more than a folder with a Markdown file in it, growing your own takes very little effort. The next time you find yourself explaining the same thing to an agent over and over, ask it to turn that into a skill if you're not doing that already, then trim the result to what's actually useful.

If you come across someone else's skill that you like, you can still take a cutting and replant it in your own setup. Just make sure to read all of it first, scripts included.

I personally like to treat skills like any other code I own, with changes showing up in my diffs and going through my usual reviews. It's also worth doing some weeding whenever a new model comes out. Claude Code, for instance, has [two commands](https://code.claude.com/docs/en/skills) that can help with that: `/doctor prompt-audit` checks your skills and configuration files for outdated or conflicting instructions, while `/skill-doctor` shows how much context each skill takes up and how often it gets used, which makes it easy to spot the ones you can do without.
