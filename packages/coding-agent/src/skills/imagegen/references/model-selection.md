# Model Selection

The Agent decides semantic intent. The Tool performs deterministic mapping and Provider fallback. Do not inspect the prompt with keyword regular expressions at runtime.

## Selection matrix

| User or task intent | Tool arguments | Built-in default (when not configured) |
| --- | --- | --- |
| Ordinary generation, concept art, draft, multiple compositions, style exploration | `model: "auto", profile: "standard"` | `gpt-image-2.5-flare` |
| Fast rough iteration | `model: "auto", profile: "fast"` | `gpt-image-2.5-flare` |
| Precise local edit, identity/product consistency, exact typography/layout, multi-reference composition, highest fidelity | `model: "auto", profile: "precision"` | `gpt-image-2.5-sunburst` |
| User explicitly requests Flare | `model: "gpt-image-2.5-flare"` | Flare |
| User explicitly requests Sunburst | `model: "gpt-image-2.5-sunburst"` | Sunburst |
| User explicitly requests GPT Image 1 | `model: "gpt-image-1"` | GPT Image 1 |
| User explicitly requests GPT Image 2 | `model: "gpt-image-2"` | GPT Image 2 |

For any explicit provider model ID, pass it unchanged. For a family name without a model ID, use the appropriate automatic profile.

## Fallback rules

- Explicit model: try other configured Providers that expose the same model. Never change the model silently.
- Automatic profiles use the configured model order. A single entry disables model fallback. Without an override, use the built-in defaults above with GPT Image 2 as fallback.
- Content-policy and safety failures stop immediately. Do not route around them through another Provider or model.
- OpenAI Codex OAuth is used only for its registered GPT Image 2 capability.

The Provider order is deterministic: active compatible Provider, OpenAI Codex, OpenAI API, then OpenRouter. The active compatible Provider keeps its resolved API key, headers, environment, and base URL.
