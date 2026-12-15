---
name: error-messages
description: Use when writing or changing an error a person or a client reads — an API's error answer, a refused field, a message on a screen. Read it while writing the message, not after.
---

# Error messages

## A code for the client, a sentence for the person

Every error carries both. A client switches on the code and never on the
words, so the words can be reworded freely. One code answers one reason: two
refusals a client would handle differently take two codes.

## A refused field's message follows the field's name

Write it to be read after the name, "cannot be blank", so whoever draws it
puts the field's label in front: "Title cannot be blank". Whichever side
refuses the field, the person reads the same sentence.

## In the reader's words

Say what went wrong, and what to do where it is not obvious, in one plain
sentence. No "please", no apology, and nothing only the code knows: not the
server, a table's name, a key or a status number.

## One reader per message

A message a developer reads may name the system's internals; one a person
reads may not. Where both read the same failure, write one for each.
