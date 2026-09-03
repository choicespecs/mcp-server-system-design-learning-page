# MCP Server System Design

An interactive, in-depth learning guide for designing a **remote Model
Context Protocol (MCP) server** — the kind an AI product runs as a hosted
service for many users at once. Built for system design interview prep.
Walks through the JSON-RPC protocol and transport layer, the capability
model (tools, resources, prompts), tool execution and isolation, session
management and horizontal scaling of streaming connections, upstream data
sources and caching, OAuth authorization and multi-tenancy, and safety /
rate limiting / observability — each one built up from a naive first-pass
answer to a scaled, production-shaped version.

## 🧞 Commands

All commands are run from the root of the project, from a terminal:

| Command                   | Action                                           |
| :------------------------ | :----------------------------------------------- |
| `npm install`             | Installs dependencies                            |
| `npm run dev`             | Starts local dev server at `localhost:4321`      |
| `npm run build`           | Build your production site to `./dist/`          |
| `npm run preview`         | Preview your build locally, before deploying     |
| `npm run astro ...`       | Run CLI commands like `astro add`, `astro check` |
| `npm run astro -- --help` | Get help using the Astro CLI                     |

## 👀 Want to learn more?

Feel free to check [our documentation](https://docs.astro.build) or jump into our [Discord server](https://astro.build/chat).
