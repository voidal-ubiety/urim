# Trace decisions with OpenTelemetry

Install OpenTelemetry in your application. At client construction, give Urim the operations that start a span, scope it to the decision and mark failures.

```ts
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { UrimClient } from "@voidal-ubiety/urim";
import { openTelemetry } from "@voidal-ubiety/urim/telemetry";

const telemetry = openTelemetry({
  startSpan: name => tracer.startSpan(name),
  withSpan: (span, run) => context.with(trace.setSpan(context.active(), span), run),
  markError: span => span.setStatus({ code: SpanStatusCode.ERROR }),
});
const client = new UrimClient({ routing, telemetry });
await client.decide(definition, ticket);
```

```python
from opentelemetry import trace
from opentelemetry.trace import StatusCode
from urim import UrimClient
from urim.telemetry import open_telemetry

telemetry = open_telemetry(
    start_span=tracer.start_span,
    use_span=lambda span: trace.use_span(
        span, record_exception=False, set_status_on_exception=False
    ),
    mark_error=lambda span: span.set_status(StatusCode.ERROR),
)
client = UrimClient(routing=routing, telemetry=telemetry)
await client.decide(definition, ticket)
```

The application configures its tracer provider, context propagation, sampling and exporters. Each `decide()` starts under its own active parent, even when calls overlap on the same client. The TypeScript scope invokes `run` synchronously so transport inherits the active context. The Python scope stays open across the awaited work. Urim ends the span when the decision finishes. A development DecisionFlow uses one span for the whole call. If production rejects a flow under an ordinary execution lock, the span records the lock error without any attempt events.

## Span and events

The single internal span is named `urim.decide`. Its `urim.decision.outcome` is `success`, `failure` or `cancelled`. A successful decision that advances through an observed fallback adds `urim.decision.recovered: true`. A terminal failure sets OpenTelemetry error status and `error.type` to the SDK error category. An out-of-contract adapter code is reported as `unknown_error`. An unexpected exception uses `unexpected_error`; the exception still propagates. Intentional cancellation leaves span status unset.

| Event | Fields |
| --- | --- |
| `urim.attempt` | `urim.tier.index` is the zero-based index in the definition. `urim.attempt.outcome` is the SDK outcome. `urim.attempt.adapter_entered` says whether the call entered the adapter. |
| `urim.skip` | Unsupported or budget-skipped tiers have `adapter_entered: false`. A candidate skipped during selection may lack a tier index if it has no matching definition tier. |
| `urim.fallback` | `urim.fallback.from_index`, `urim.fallback.to_index` and `urim.fallback.reason` record an executed transition after an eligible failure or budget skip. |

An entered adapter can reject missing credentials locally before any HTTP send. Plans and unexecuted fallback branches produce no attempt events. Event timestamps come from the observed steps. Urim adds the events to the span after decision work completes.

The integration records the fields above. Inputs, answers, tenant or contract identifiers, credentials, request bodies, exception messages and provider replies stay out of Urim’s spans. Existing application instrumentation retains its own configuration. Telemetry leaves execution lock identity and result shapes unchanged.
