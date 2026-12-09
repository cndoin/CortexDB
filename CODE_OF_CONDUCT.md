# Contributor Covenant Code of Conduct

## Our pledge

We as members, contributors, and leaders pledge to make participation in the CortexDB community a harassment-free
experience for everyone, regardless of age, body size, visible or invisible disability, ethnicity, sex characteristics,
gender identity and expression, level of experience, education, socio-economic status, nationality, personal appearance,
race, caste, colour, religion, or sexual identity and orientation.

We pledge to act and interact in ways that contribute to an open, welcoming, diverse, inclusive and healthy community.

## Our standards

Examples of behaviour that contributes to a positive environment:

- Demonstrating empathy and kindness toward other people
- Being respectful of differing opinions, viewpoints and experiences
- Giving and gracefully accepting constructive feedback
- Accepting responsibility and apologising to those affected by our mistakes, and learning from the experience
- Focusing on what is best not just for us as individuals, but for the overall community

Examples of unacceptable behaviour:

- The use of sexualised language or imagery, and sexual attention or advances of any kind
- Trolling, insulting or derogatory comments, and personal or political attacks
- Public or private harassment
- Publishing others' private information, such as a physical or email address, without their explicit permission
- Other conduct which could reasonably be considered inappropriate in a professional setting

## A standard specific to this project

CortexDB is a memory engine for AI agents, and its behaviour is defined by the evidence in its repository rather than by
enthusiasm. Two practices follow from that, and they are the ones this project will actually enforce:

**Do not claim a measurement you have not run.** Benchmark figures, latency numbers, coverage percentages and recalled
results are reproducible or they are not published. "Faster than X" requires the same dataset, model, budget and scoring
as X, with the harness committed so a third party can rerun it. This is not a stylistic preference: a memory engine whose
numbers cannot be checked is indistinguishable from one whose numbers were invented, and the entire case for the project
is that it can be checked.

**Report the result that did not work.** Negative findings are results and belong in `BENCHMARK_RESULTS.md` alongside the
positive ones, with the configuration that produced them. A test that fails is either a bug to fix or a standard that
should change deliberately and in public — never a test to delete.

Disagreement on these points is welcome and should be raised as an issue. What is not acceptable is quietly editing a
number, dropping a losing comparison, or presenting an intention as an outcome.

## Enforcement responsibilities

Community leaders are responsible for clarifying and enforcing our standards of acceptable behaviour and will take
appropriate and fair corrective action in response to any behaviour that they deem inappropriate, threatening, offensive
or harmful.

Community leaders have the right and responsibility to remove, edit or reject comments, commits, code, wiki edits,
issues and other contributions that are not aligned to this Code of Conduct, and will communicate reasons for moderation
decisions when appropriate.

## Scope

This Code of Conduct applies within all community spaces, and also applies when an individual is officially representing
the community in public spaces. Examples of representing our community include using an official email address, posting
via an official social media account, or acting as an appointed representative at an online or offline event.

## Enforcement

Instances of abusive, harassing or otherwise unacceptable behaviour may be reported through the repository's
[private reporting page](https://github.com/cndoin/CortexDB/security) -- the same channel `SECURITY.md` names for
vulnerabilities, used here so the project does not invent a contact address it cannot monitor. All complaints will be
reviewed and investigated promptly and fairly.

**MEASURED NOTE:** my first draft of this document said "the address listed in `SECURITY.md`", and `SECURITY.md` contains
no address -- it names a web page. A conduct policy that sends a reporter to a channel that does not exist is worse than
one that says nothing, because it discourages the report while appearing to invite it. Checked rather than assumed.

All community leaders are obligated to respect the privacy and security of the reporter of any incident.

## Enforcement guidelines

Community leaders will follow these Community Impact Guidelines in determining the consequences for any action they deem
in violation of this Code of Conduct:

### 1. Correction

**Community impact:** Use of inappropriate language or other behaviour deemed unprofessional or unwelcome in the
community.

**Consequence:** A private, written warning from community leaders, providing clarity around the nature of the violation
and an explanation of why the behaviour was inappropriate. A public apology may be requested.

### 2. Warning

**Community impact:** A violation through a single incident or series of actions.

**Consequence:** A warning with consequences for continued behaviour. No interaction with the people involved, including
unsolicited interaction with those enforcing the Code of Conduct, for a specified period of time. This includes avoiding
interactions in community spaces as well as external channels like social media. Violating these terms may lead to a
temporary or permanent ban.

### 3. Temporary ban

**Community impact:** A serious violation of community standards, including sustained inappropriate behaviour.

**Consequence:** A temporary ban from any sort of interaction or public communication with the community for a specified
period of time. No public or private interaction with the people involved, including unsolicited interaction with those
enforcing the Code of Conduct, is allowed during this period. Violating these terms may lead to a permanent ban.

### 4. Permanent ban

**Community impact:** Demonstrating a pattern of violation of community standards, including sustained inappropriate
behaviour, harassment of an individual, or aggression toward or disparagement of classes of individuals.

**Consequence:** A permanent ban from any sort of public interaction within the community.

## Attribution

This Code of Conduct is adapted from the [Contributor Covenant][homepage], version 2.1, available at
[https://www.contributor-covenant.org/version/2/1/code_of_conduct.html][v2.1].

The Community Impact Guidelines were inspired by
[Mozilla's code of conduct enforcement ladder][Mozilla CoC].

[homepage]: https://www.contributor-covenant.org
[v2.1]: https://www.contributor-covenant.org/version/2/1/code_of_conduct.html
[Mozilla CoC]: https://github.com/mozilla/diversity
