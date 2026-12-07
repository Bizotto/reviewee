# ADR 012: Freeze rounding in the legacy SUSEP filing

Status: accepted

The 2025 SUSEP filing must reproduce exactly the rounding that was approved by the regulator.
The shared `roundPremium` helper is expected to change (banker's rounding, per-product rules).
Decision: the legacy filing keeps its own frozen copy of the approved rounding, and the
duplication is intentional. Do not replace it with the shared helper.
