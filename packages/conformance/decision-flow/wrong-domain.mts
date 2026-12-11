import { FlowBranch, QuestionKind, type ChoiceQuestion } from "@voidal-ubiety/urim";

enum Destination {
  Original = "original",
  Changed = "changed",
}
enum CardStatus {
  NoReport = "no_report",
}
enum Disposition {
  Billing = "billing",
  ManualReview = "manual_review",
}

const question = {
  id: "refund_destination",
  kind: QuestionKind.Choice,
  instructions: "Where does the ticket ask to be refunded?",
  options: [
    { id: Destination.Original, description: "Original payment method" },
    { id: Destination.Changed, description: "Different payment method" },
  ],
} satisfies ChoiceQuestion<Destination>;

new FlowBranch({
  question,
  cases: { [Destination.Original]: Disposition.Billing, [Destination.Changed]: Disposition.ManualReview },
});
new FlowBranch({
  question,
  cases: {
    [Destination.Original]: Disposition.Billing,
    [Destination.Changed]: Disposition.ManualReview,
    [CardStatus.NoReport]: Disposition.ManualReview,
  },
});
new FlowBranch({
  question,
  cases: { [Destination.Original]: Disposition.Billing },
});
