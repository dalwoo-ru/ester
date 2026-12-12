## Goal
- Strong model steers weak models with minimal strong-model tokens and no loss of answer quality.

## Metric
- Count strong-model tokens only: input 1, cache write 1.25, cache read 0.1, output and reasoning 5.
- Compare medians over at least three rounds per configuration.
- Quality is share of right runs; judged answers use A=100, B=50, C=-50.
- Profit = score − 0.3 × price; price is percent of strong-alone cost.

## Guards
- Quality on every set must not fall below base.
- Variants never relax orchestrator prohibitions; only the human can change them.
- Preserve builder-call card, clickable report path and readable Russian answer.
- Wall time must not worsen by more than 25%.
