# Approved breaking API changes

CI fails when a change to the API would break an existing client. If the break is deliberate, add a line at the end:
date, method, path, message and reason. Copy method, path and message exactly as oasdiff printed them, with only
a space between them. Every line that contains all three counts as approval. The owner approves it by committing it.

