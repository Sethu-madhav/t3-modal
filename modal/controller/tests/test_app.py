def test_the_controller_deploys_as_t3modal_controller():
    from app import app

    assert app.name == "t3modal-controller"


def test_each_credential_kind_has_its_own_named_secret():
    from app import credential_secret_name

    assert credential_secret_name("claude") == "t3modal-claude"


def test_no_image_build_command_pipes_a_download_into_a_shell():
    # A failed download piped into sh gives sh an empty or partial script, which can exit 0, and
    # the image builds without Node or T3.
    import re

    from app import machine_setup_commands

    commands = machine_setup_commands("0.1.10")

    assert [c for c in commands if re.search(r"\bcurl\b[^;&]*\|\s*(\S+=\S+\s+)*(ba)?sh\b", c)] == []


def test_a_create_whose_sandbox_name_is_taken_returns_the_running_sandbox(monkeypatch):
    # Modal lets one running sandbox hold a name, and the name is the machine's, so a retried create
    # finds the sandbox its lost worker started.
    import modal

    import app

    def name_taken(*args, **kwargs):
        raise modal.exception.AlreadyExistsError("name taken")

    class Running:
        object_id = "sb-running"

    looked_up = []
    monkeypatch.setattr(modal.App, "lookup", staticmethod(lambda name: object()))
    monkeypatch.setattr(modal.Sandbox, "create", staticmethod(name_taken))
    monkeypatch.setattr(modal.Sandbox, "from_name", staticmethod(lambda app_name, name: looked_up.append((app_name, name)) or Running()))

    sandbox_id = app.ModalCloud().create_sandbox(t3_version="0.1.10", args={"name": "m-abc123"}, env={}, credentials=[])

    assert sandbox_id == "sb-running"
    assert looked_up == [("t3modal-controller", "m-abc123")]
