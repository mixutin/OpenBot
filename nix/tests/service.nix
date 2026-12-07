# NixOS VM test: boots a machine with services.openbot in enterprise mode and checks
# that the server answers. Needs KVM and builds OpenBot from source:
#   nix build .#nixosTests.service -L
# (Interactive: nix run .#nixosTests.service.driverInteractive)
{ module }:
{
  name = "openbot-service";

  nodes.machine =
    { ... }:
    {
      imports = [ module ];
      virtualisation.memorySize = 2048;
      services.openbot = {
        enable = true;
        mode = "enterprise";
        host = "0.0.0.0";
        publicUrl = "http://machine:7420";
        openFirewall = true;
        # Agents run in Docker; no host Claude Code needed for this test.
        claudeCode = null;
      };
    };

  testScript = ''
    import json

    machine.wait_for_unit("openbot.service")
    machine.wait_for_open_port(7420)

    bootstrap = json.loads(machine.succeed("curl -sf http://127.0.0.1:7420/api/bootstrap"))
    print(bootstrap)
    assert bootstrap["mode"] == "enterprise", bootstrap
    assert bootstrap["setupRequired"] is True, bootstrap

    # The web app is served too.
    machine.succeed("curl -sf http://127.0.0.1:7420/ | grep -qi '<html'")

    # Data lives in the state directory and belongs to the service user.
    machine.succeed("test \"$(stat -c %U /var/lib/openbot)\" = openbot")

    # The admin helper works on the same database as the running service.
    machine.succeed("openbot-admin create-owner --email owner@example.com --name Owner")
    machine.succeed("openbot-admin invite --role admin | grep -q 'http://machine:7420/invite/'")
    bootstrap = json.loads(machine.succeed("curl -sf http://127.0.0.1:7420/api/bootstrap"))
    assert bootstrap["setupRequired"] is False, bootstrap
  '';
}
