"""Observations: receptions and their reads. It may later declare its own database file for its high-volume data.

Its public interface is ``api``; its schema steps are in ``migrations`` (step 1: the public observation sources) and
the sources' store is ``sources`` (core/README.md, "Modules"). Another module may import ``mecon_core.observations.api`` and nothing else here.
"""
