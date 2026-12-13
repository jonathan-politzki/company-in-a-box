# Goal: What Is Working

Audit the full House log, notes, and resident traces to answer: **what is actually working, and what is noise?**

1. Use `query_house_sql` and `search_house` to compare outbound actions, replies, booked calls, and payments across channels and angles.
2. Write a concrete `insight` note citing real counts (and explicitly record null findings when nothing is working yet).
3. If the Reader is missing important signals or logging noisy notes, read `reader` with `read_instruction` and improve it using `rewrite_instruction`.
