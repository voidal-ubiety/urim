from enum import StrEnum

from urim import ChoiceQuestion, FlowBranch, QuestionOption


class Destination(StrEnum):
    ORIGINAL = "original"
    CHANGED = "changed"


class CardStatus(StrEnum):
    NO_REPORT = "no_report"


class Disposition(StrEnum):
    BILLING = "billing"
    MANUAL_REVIEW = "manual_review"


question: ChoiceQuestion[Destination] = ChoiceQuestion(
    id="refund_destination",
    instructions="Where does the ticket ask to be refunded?",
    options=(
        QuestionOption(Destination.ORIGINAL, "Original payment method"),
        QuestionOption(Destination.CHANGED, "Different payment method"),
    ),
)
FlowBranch[Destination, Disposition](
    question=question, cases={Destination.ORIGINAL: Disposition.BILLING, Destination.CHANGED: Disposition.MANUAL_REVIEW}
)
FlowBranch[Destination, Disposition](
    question=question,
    cases={
        Destination.ORIGINAL: Disposition.BILLING,
        Destination.CHANGED: Disposition.MANUAL_REVIEW,
        CardStatus.NO_REPORT: Disposition.MANUAL_REVIEW,
    },
)
