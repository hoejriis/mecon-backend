"""Diagnostics: the content-free records a signed-in app sends about its own behaviour (Reader API draft 29,
``POST /diagnostics``; core/README.md, "App diagnostics").

Its public interface is ``api``; its schema steps are in ``migrations``. Another module, or the framework, may import
``mecon_core.diagnostics.api`` and nothing else here.
"""
