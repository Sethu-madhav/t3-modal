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
