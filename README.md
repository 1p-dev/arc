# Easy

Easy is an AI platform you run yourself: a team of agents that remember you, work for you on the apps you already use, and belong to you rather than to an AI company.

You start with a main assistant, a general worker and a coordinator, and add specialists from a gallery as the work grows. You talk to them the way you would message a colleague, in the web app, on WhatsApp, Telegram, Slack or email, or out loud. They write and edit documents, build pages, read and send email, run processes on a schedule, hand work to each other, and remember what they learn.

Easy works with a wide range of AI providers. You bring the account, whether a subscription you already hold or an API key, and switch between them from a dropdown. Your memory, files and agents stay where they are whichever provider answers.

## Think of it as an office

The AI models are the workers. Easy is the office. On its own a model is a capable person in an empty room: it improvises every note, every phone call and every filing system, and forgets everything overnight. Easy gives it paper, a filing cabinet, lifts, a procedures binder, team rooms, a front desk and a safe, so its effort goes into your work rather than into rebuilding the building each morning. [Easy as an office](docs/start/the-office.md) takes the picture further, and says where it breaks.

## Documentation

The documentation lives in [docs/](docs/README.md) and is written for two readers.

- **[Using Easy](docs/README.md)** is for the people who run a business on it: what it can do, how to work with it, what each part is, guides and worked recipes. Start with [What Easy is](docs/start/what-is-easy.md) and [Your first hour](docs/start/first-hour.md).
- **[Technical documentation](docs/technical/README.md)** is for developers, integrators and self-hosters: the architecture, the runtime, each subsystem, the flow language, the memory stack, generated reference pages, and how to develop, test and operate it.

Some parts of Easy are early access and the pages say so where it matters.

## Getting started

- **Run it from a checkout:** [Setting up a development environment](docs/technical/develop/setup.md).
- **Operate an installation:** [Operating Easy](docs/technical/operate/README.md).
- **Call it from your own software:** [The LLM endpoint](docs/technical/reference/llm-endpoint.md).

## Repository layout

| Directory | What it holds |
|---|---|
| `runtime/` | The runtime: agents, sessions, tools, skills, channels, jobs, flows, the vault and the HTTP and WebSocket surfaces |
| `ui/` | The web app |
| `flowdown/` | The flow language: linter, schema and the runtime library compiled flows use |
| `services/` | The voice bot, the search indexer, the vault broker, the document toolchain and the OAuth relay |
| `platform-tests/`, `evals/` | Cross-component tests and live evaluations |
| `docs/` | This documentation |

[Repository layout](docs/technical/architecture/repository.md) goes directory by directory.

## Contributing

Read [Conventions and contributing](docs/technical/develop/contributing.md) before opening a change: it covers the toolchain, the tests a change must run, the staging rules and the guards that keep a running installation safe.

## Licence

The runtime is published under the MIT licence; see `runtime/LICENSE`. [Licensing](docs/technical/licensing.md) records what each part of the repository declares and the third-party components worth knowing about.
