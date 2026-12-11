import {
  telemetryErrorCode,
  type DecisionEvent,
  type DecisionTelemetry,
  type EventFields,
  type ObserveDecision,
} from "./decision-observer.ts";

interface TelemetrySpan {
  setAttribute(name: string, value: string | boolean): unknown;
  addEvent(name: string, fields: EventFields, time: number): unknown;
  end(): void;
}

interface TelemetryOperations<Span extends TelemetrySpan> {
  startSpan(name: string): Span;
  /** Activate the span in the current context and invoke run synchronously. */
  withSpan(span: Span, run: () => void): void;
  markError(span: Span): void;
}

function safely(operation: () => unknown): void {
  try {
    operation();
  } catch {
    // Instrumentation belongs to the application. Its errors cannot change a decision.
  }
}

/** Trace each ordinary decision with application-owned OpenTelemetry operations. */
export function openTelemetry<Span extends TelemetrySpan>({
  startSpan,
  withSpan,
  markError,
}: TelemetryOperations<Span>): DecisionTelemetry {
  return {
    async run(decide) {
      let span: Span;
      try {
        span = startSpan("urim.decide");
      } catch {
        return decide();
      }

      const events: {
        name: DecisionEvent;
        fields: EventFields;
        time: number;
      }[] = [];
      const observe: ObserveDecision = (name, fields) => {
        events.push({
          name,
          fields,
          time: Date.now(),
        });
      };

      const finish = (outcome: "success" | "failure" | "cancelled", errorType?: string): void => {
        safely(() => span.setAttribute("urim.decision.outcome", outcome));
        if (errorType !== undefined) {
          safely(() => span.setAttribute("error.type", errorType));
          safely(() => markError(span));
        }
      };

      // A custom context manager may fail before or after invoking the callback.
      // Retain the original promise so a tracing failure never dispatches twice.
      let decision: ReturnType<typeof decide> | undefined;
      try {
        safely(() =>
          withSpan(span, () => {
            decision ??= decide(observe);
          }),
        );

        const result = await (decision ??= decide());
        if (result.ok) {
          finish("success");
          if (events.some((event) => event.name === "urim.fallback")) {
            safely(() => span.setAttribute("urim.decision.recovered", true));
          }
        } else if (result.error.type === "cancelled") {
          finish("cancelled");
        } else {
          finish("failure", telemetryErrorCode(result.error.type));
        }
        return result;
      } catch (error) {
        finish("failure", "unexpected_error");
        throw error;
      } finally {
        // Keep application observer callbacks off the dispatch path.
        for (const { name, fields, time } of events) safely(() => span.addEvent(name, fields, time));
        safely(() => span.end());
      }
    },
  };
}
