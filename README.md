# DSH Memory & Skills — standalone workbench

A local deterministic prototype for project-scoped agent memory and human-approved skill publishing. Personal preferences may be shared; project facts remain scoped. Skill candidates require approval. Published skills can be updated and restored.

## Quick start

Node.js 24+, no npm install, model API key or running DeepSeek Harness:

~~~sh
npm test
node workbench.mjs --port 0
~~~

Open the printed loopback URL. Use synthetic Alpha and Beta projects. Save a project fact and a personal preference in Alpha, then switch to Beta: the preference is shared and the project fact is absent. Propose a sample skill and check the managed list before and after approval. Stop with Ctrl+C.

## Scope and provenance

This is a reduced release of our standalone DSH Memory & Skills workbench, with a memory and procedural learning design inspired by Hermes Agent. It contains mock extraction and review, no bundled Hermes or DeepSeek Harness installation, native host package, account profile, real conversations or Grok provider. The retained interface code is exercised against local stand-ins, not a bundled host SDK.

## Related projects

- [checkpointed-research](https://github.com/fushui-ui/checkpointed-research)
- [oss-project-due-diligence](https://github.com/fushui-ui/oss-project-due-diligence)
