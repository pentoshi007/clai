# Wireless, embedded devices, IoT and OT

Use for radio, firmware and physical/process-connected systems. The test boundary is not just an IP address: include devices, radio identifiers, frequencies, physical location, ownership and process impact. NIST WLAN guidance supplies lifecycle context, not modern WPA3 implementation details; research the observed chipset/firmware/protocol. Golden rule for this whole domain: passive before active, lab before live, and never let a security test become the process incident it was hired to prevent.

## Wireless: observe the real deployment

Establish available adapters, bands, driver/mode support, capture quality, channel/time coverage and target BSSIDs or equivalent device IDs. Passive visibility is incomplete; an empty capture can mean wrong channel, missing hardware capability, weak signal or sleeping clients. Do not call that absence of wireless exposure.

Separate intended network policy from negotiated behavior. Inventory APs/clients, SSIDs/BSSIDs, security/authentication suites, management-frame protection, enterprise certificate validation, roaming, provisioning, captive portal and guest-to-internal segmentation. SSID names and physical proximity do not establish ownership.

| Observed design | Hypothesis | Bounded proof |
| --- | --- | --- |
| Enterprise Wi-Fi/EAP | Client trusts incorrect server identity, weak enrollment/profile delivery | Controlled test client/profile and agreed test AP; confirm credential/auth boundary without capturing others' secrets |
| Mixed/transition security | Downgrade or legacy behavior contradicts intended guarantees | Capture actual negotiated suite and reproduce on the relevant client/AP firmware |
| Guest/captive portal | Portal bypass, client isolation or wired-network boundary failure | Own controlled hosts and service access; portal UI behavior alone isn't segmentation proof |
| AP management/provisioning | Default/reused credentials, unauthenticated enrollment, exposed management plane | Identify exact device and authorized benign admin/canary operation |
| BLE/GATT/pairing | Sensitive operation not bound to pairing/encryption/authenticated peer; replay/state ambiguity | Controlled peripherals/clients, characteristic operation and observed device effect |

Wi-Fi depth: WPA2/WPA3 transition behavior, PMF (802.11w) actually required vs optional, EAP method and inner-auth validation on real client profiles (the mis-issued profile is the vulnerability), rogue-AP acceptance by managed clients in a lab, WPS where still enabled, per-SSID client isolation proven host-to-host, and the wired side: does wireless authentication land the client on the promised VLAN with the promised ACLs ([network and infrastructure](network-infra.md)).

BLE and short-range: enumerate GATT services/characteristics with a controlled central; test which sensitive reads/writes/commands need pairing, encryption, and authenticated characteristics; replay and ordering attacks against your own device; pairing mode downgrade (Just Works where MITM was promised); firmware-update characteristics accepting unsigned images. Extend the same model to Zigbee/Z-Wave/Thread/LoRaWAN when present: join/rejoin security, network-key handling, frame counters and replay, gateway trust. Active radio tests may disrupt or reach unintended neighbors. Keep deauthentication, rogue APs, jamming, authentication coercion and high-volume traffic out of default non-destructive testing; use the explicit rules of engagement and an isolated lab where needed. A captured handshake is not a recovered password; a recovered password is not proof of all network privileges.

## Firmware and IoT: multiple linked surfaces

Record device model/revision, firmware version/hash, architecture, update format, boot/signing scheme and acquisition method. Preserve original firmware and chain of custody. Treat vendor firmware, extracted filesystem and runtime as distinct evidence.

Adapt the analysis to what is available:

- Documentation/firmware extraction: identify partitions, filesystems, configs, manifests, binaries, libraries and update logic. Strings and an outdated component name are leads, not confirmed vulnerabilities.
- Static analysis: trace network/IPC/physical inputs to privileged services, credential storage, parser logic, debug features, startup scripts and update verification.
- Emulation: reproduce relevant services with controlled networking and fixtures; document missing hardware, peripherals and boot assumptions.
- Device runtime: observe actual bindings, authentication, IPC, filesystem permissions, update/recovery and boot enforcement under the target revision.
- Physical interfaces: inspect UART/JTAG/SWD/debug/storage access only when hardware and actions are in scope; opening, flashing or probing a device may change evidence or brick it.

The firmware elite workflow: entropy/layout analysis to find compressed/encrypted regions; filesystem walk for credentials, keys, and update code; binary inventory scored by exposure (listening services first); emulation or device runtime to confirm static leads; update-mechanism audit as its own engagement (signature verification through parse → key selection → downgrade/recovery → install; a verified download with an unverified install is broken). Debug services (telnet, UART shells, leftover test endpoints) are proven on the device, with the production-vs-debug-build question answered explicitly. Hardcoded credentials are classified by privilege proven, not by presence.

A shell in an emulation image isn't proof of access on the device. A hardcoded test key in source isn't proof it ships or is accepted. Signature verification must be traced through update parsing, key selection, downgrade/recovery and installation; verifying only the transport misses the trust boundary.

IoT often spans device, companion mobile app, local radio/LAN, cloud API, provisioning and fleet management. Use controlled devices and accounts to test whether possession of one device/credential authorizes another tenant/device (device-ID authorization in cloud APIs is the classic fleet bug: test [web and API](web-api.md) object authorization with device identities). Don't assume success at one plane implies fleet compromise. Provisioning flows (claiming codes, QR onboarding, BLE setup APs) deserve the recovery-flow treatment: token lifetime, binding to account, re-claim after factory reset.

## OT/ICS: safety changes the proof strategy

Identify process owners, safety/reliability constraints, maintenance window, approved passive/active methods, engineering stations, controller/HMI/historian boundaries, vendor dependencies and emergency stop authority. If these are not established, do passive analysis and resolve the missing operational boundary before active device tests.

Prefer captures, configuration review, architecture verification, testbeds and vendor-approved safe queries. Do not fuzz a live controller, write registers/logic, change process state, restart equipment or stress a fragile service merely to demonstrate impact. The objective is a defensible control/path assessment without causing the harm being modeled.

**Purdue/zone method:** classify every asset by level (0 process, 1 controllers, 2 supervision, 3 operations/historians, 3.5 IDMZ, 4/5 enterprise) and test conduits between zones with the segmentation method in [network and infrastructure](network-infra.md). Findings are conduit violations and identity paths (engineering workstation reach, historian replication, remote-access jumps), proven with designated benign endpoints or a representative lab. Protocol depth (read-only where approved): Modbus/TCP (502, no auth by design — reachability is the boundary), DNP3 (20000, SA authentication presence), BACnet/IP (47808, Who-Is/I-Am enumeration posture), S7comm (102), EtherNet/IP (44818), OPC UA (4840, security mode and certificate validation), IEC 104 (2404), MQTT (1883/8883, broker auth and topic ACLs). For each: identify master/outstation roles from passive capture, verify whether writes would be accepted only in lab/testbed, and map observed behavior to ATT&CK for ICS and IEC 62443 zones/conduits without forcing enterprise techniques into the plant.

For a path from enterprise access to OT, prove network and identity edges using designated benign endpoints or a representative lab, and label unexercised process consequences as inferred. Reachability to an OT subnet is not control of a process; an engineering workstation vulnerability doesn't prove safety-system compromise. Safety instrumented systems are report-only unless the engagement, with process-owner sign-off, says otherwise.

Record visibility and live-validation limits prominently. Map relevant observed behavior to the correct ATT&CK domain and current technique definitions. Do not transplant every enterprise tactic into industrial environments.

## Reconcile and restore

Return test devices, profiles, APs, pairing state, firmware and networking to the agreed state. Preserve captures securely and limit retention of incidental third-party traffic. Report tested channels/devices/revisions/vantages and gaps from absent hardware, encrypted visibility, inaccessible firmware or prohibited process interactions. In this domain a "blocked" disposition with the safety prerequisite named is a professional result; a bricked device or a tripped process is not.

## When blocked in wireless, IoT and OT: research the next step

Hardware stalls are normal; guessing is not. No visibility: check band/channel/mode capability and adapter support before concluding absence, and research the chipset/driver's monitor and injection support. Firmware opaque: identify compression/encryption and the SoC architecture, then research the vendor's update format and boot chain (datasheets, vendor SDKs, prior teardown research) instead of random extraction. Device behavior unclear: find the protocol specification or vendor manual for the exact function codes/characteristics and test read-only semantics in the lab. OT path blocked by safety: that is a correct outcome — deepen passive work (longer captures, config review, historian/engineering-station analysis) and research vendor-approved assessment methods; never escalate to live writes to "unblock" yourself. Every hardware gap (missing adapter, no spare device, no testbed) goes in the ledger as a blocked disposition with its prerequisite.

**Signature moves practitioners try early:** passive inventory across all bands/channels before transmitting; certificate/profile review for enterprise Wi-Fi mis-issuance; BLE GATT walk with a phone-grade central to find unauthenticated writes; firmware strings-to-services triage (listeners first); update-signature trace before payload work; in OT, historian and engineering-station review before any controller conversation.

## Research shelf (open these when stuck)

- [OWASP IoT and FSTM](https://github.com/OWASP/www-project-internet-of-things) — firmware analysis workflow and test relationships.
- [HackTricks hardware and radio](https://hacktricks.wiki/en/hardware-physical-access/index.html) — device and wireless techniques.
- Vendor datasheets, protocol specifications (Modbus, DNP3, BACnet, OPC UA organizations), and chipset/driver docs for the exact hardware revision.
- [NIST SP 800-82](https://csrc.nist.gov/pubs/sp/800/82/r3/final) and IEC 62443 guidance for OT assessment boundaries.
