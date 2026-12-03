### Feature — operator UI: permission templates for agents (2026-12-03)

The admin-ui pin moves to idaria-admin `2241175` (#29). The permissions dialog of an agent on the
canvas offers the templates Basis, Fachbereich and Vertraulich: they preset who may use the agent
(everyone or the people and roles named for it), in which channels, and whether colleagues may
consult it. Every change is previewed before it is applied; applying writes the availability (with
its revision, ADR 0277) and the consultation switches. A UI preset only: the kernel knows no
permission levels and stores none.
