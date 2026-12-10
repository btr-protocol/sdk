// SPDX-License-Identifier: MIT
pragma solidity =0.8.38;

import {Test, console} from "forge-std/Test.sol";
import {LayoutV14Lib as L} from "../../src/libraries/LayoutV14Lib.sol";
import {ImpactFloorLib as IF} from "../../src/libraries/ImpactFloorLib.sol";
import {ImpactFloorVectors as V} from "./ImpactFloorVectors.sol";

/// @notice Generator: `ImpactFloorLib.step` outputs for the SDK swap-bump vectors (D-057 arm on the
///         carried |D'| >= UA, D-058 adjB = mark x KB/20 x disp x (1 - dt/SW)), printed as JSON
///         lines (`ROW {...}`), disp and coop included. Copy into dex-evm test/v15/, run with -vv.
contract SdkBumpVectorsTest is Test {
  uint256 internal constant NOW = 1_800_000_000;
  uint256 internal constant MARK = 3000e18;
  uint256 internal constant ODD = 1377248053845985067008; // WETH replay #3580 mark
  uint256 internal constant BOOK = 1e21 | (1e21 << 128);
  uint256 internal constant DISP = 346; // live WETH dispersion at the owner's 12-10 cluster (pbps)
  uint256 internal constant SEED = 1000 | (40 << 16) | (5 << 24) | (2 << 32) | (20_000 << 40);
  uint256 internal constant KBW = SEED | (25 << 64) | (5 << 72) | (1000 << 80);

  function _c3a(int256 d, uint256 tD, uint256 p, uint256 al) internal pure returns (uint256) {
    return (uint256(d) & 0xffffff) << L.C3_IMP_D | tD << L.C3_IMP_TD | p << L.C3_IMP_P | al << L.C3_IMP_AL | 0x1234;
  }

  function _v(uint256 u) internal pure returns (uint256) {
    return u * 1e15;
  }

  function _q(uint256 x) internal pure returns (string memory) {
    return string.concat('"', vm.toString(x), '"');
  }

  struct In {
    uint256 px;
    uint256 mark;
    uint256 vol;
    uint256 c3;
    uint256 obs;
    uint256 disp;
    bool sell;
    bool coop;
    uint256 now_;
  }

  function _row(string memory name, In memory r) internal pure returns (uint256 c3n) {
    uint256 px1;
    (px1, c3n) = IF.step(r.px, r.mark, r.vol, BOOK, r.c3, r.obs, r.disp, r.sell, r.coop, r.now_);
    string memory a = string.concat(
      'ROW {"name":"', name, '","px":', _q(r.px), ',"mark":', _q(r.mark), ',"vol":', _q(r.vol), ',"s0":', _q(BOOK)
    );
    string memory b = string.concat(
      ',"c3":', _q(r.c3), ',"obs":', _q(r.obs), ',"disp":', _q(r.disp), ',"selling":', r.sell ? "true" : "false"
    );
    string memory c = string.concat(
      ',"coop":', r.coop ? "true" : "false", ',"now":', _q(r.now_), ',"px1":', _q(px1), ',"c3n":', _q(c3n), "}"
    );
    console.log(string.concat(a, b, c));
  }

  /// @dev A public dead-zone trade of `u` ppm at the mark, fresh obs, the cluster's disp.
  function _t(uint256 c3, uint256 u, bool sell, uint256 now_) internal pure returns (In memory) {
    return In(MARK, MARK, _v(u), c3, now_, DISP, sell, false, now_);
  }

  function test_emit_vectors() public pure {
    // the committed vector rows, coop = false, re-evaluated here
    uint256[11][] memory v = V.all();
    for (uint256 i; i < v.length; ++i) {
      (uint256 px1, uint256 c3n) =
        IF.step(v[i][0], v[i][1], v[i][2], v[i][3], v[i][4], v[i][5], v[i][6], v[i][7] != 0, false, v[i][8]);
      require(px1 == v[i][9] && c3n == v[i][10], "committed vector");
    }
    console.log(string.concat("VEC ", vm.toString(v.length)));

    // D-057 arming on the carried |D'|
    _row("arm: |D'| 2000 >= UA from rest, own arm free, AL 1", _t(_c3a(0, NOW - 30, KBW, 0), 2000, false, NOW));
    _row("arm: |D'| = UA exactly arms", _t(_c3a(0, NOW - 30, KBW, 0), 1000, true, NOW));
    _row("below UA from rest: no pay, no arm", _t(_c3a(0, NOW - 30, KBW, 0), 999, false, NOW));
    uint256 c = _row("split 1: 600 from rest, no arm", _t(_c3a(0, NOW - 60, KBW, 0), 600, false, NOW));
    c = _row("split 2: carried 600 + 600 arms, unpaid", _t(c, 600, false, NOW));
    _row("split 3: same second pays in full", _t(c, 600, false, NOW));
    c = _row("cross-second 1: sell 700", _t(_c3a(0, NOW - 60, KBW, 0), 700, true, NOW));
    c = _row("cross-second 2: decayed 525 + 700 arms", _t(c, 700, true, NOW + 1));
    _row("cross-second 3: next clip pays at dt 1", _t(c, 100, true, NOW + 2));
    c = _row("net 1: buy 900", _t(_c3a(0, NOW - 60, KBW, 0), 900, false, NOW));
    _row("net 2: sell 900 nets to 0, no arm", _t(c, 900, true, NOW));
    _row("restoring past zero to |D'| >= UA arms", _t(_c3a(500, NOW, KBW, 0), 2000, true, NOW));
    _row("restoring inside |D| to |D'| >= UA re-arms, pays the live arm", _t(_c3a(5000, NOW, KBW, 1), 100, true, NOW + 2));
    _row("decayed D past H: 960 x 3/16 + 999 arms", _t(_c3a(960, NOW - 5, KBW, 0), 999, false, NOW));
    // decay chain after the arm, alternating sides
    c = _c3a(0, NOW, KBW, 1);
    for (uint256 dt; dt < 7; ++dt) {
      c = _row(string.concat("decay chain: sub-UA swap at dt ", vm.toString(dt)), _t(c, 100, dt % 2 == 1, NOW + dt));
    }
    _row("window over at dt = SW: no pay, AL 0", _t(_c3a(0, NOW, KBW, 1), 100, false, NOW + 5));
    // D-058 sizing: linear in disp and KB
    In memory r = _t(_c3a(0, NOW, KBW, 1), 100, false, NOW + 1);
    r.disp = 0;
    _row("disp 0 pays no bump, carries AL", r);
    r.disp = 1600;
    _row("disp 1600 at dt 1", r);
    r.disp = 900_000;
    _row("disp at MAXD, capped sum", r);
    _row("KB 100 SW 15 at dt 7 on an odd mark (ceil)", In(ODD - 7, ODD, _v(100), _c3a(0, NOW, SEED | (100 << 64) | (15 << 72) | (1000 << 80), 1), NOW + 7, 777, true, false, NOW + 7));
    _row("KB 1 at dt 4 (ceil to 1 wei+)", _t(_c3a(0, NOW, SEED | (1 << 64) | (5 << 72) | (1000 << 80), 1), 100, false, NOW + 4));
    // coop
    In memory k = _t(_c3a(0, NOW, KBW, 1), 100, false, NOW + 1);
    k.coop = true;
    _row("coop: armed leg, pays none, carries AL 2", k);
    k = _t(_c3a(0, NOW - 30, KBW, 0), 2000, true, NOW);
    k.coop = true;
    _row("coop: |D'| >= UA arms without paying", k);
    k = In(MARK, MARK, _v(300_000), _c3a(0, NOW, KBW, 1), NOW - 1, DISP, false, true, NOW + 1);
    _row("coop: floor still charged, bump exempt (buy u 30%)", k);
    k.coop = false;
    _row("public twin of the coop floor row pays floor + bump", k);
    // state edges
    _row("clock before tA reads dt 0: full", _t(_c3a(0, NOW, KBW, 1), 100, false, NOW - 1));
    _row("AL past tD + 1: no arm read", _t(_c3a(0, 3, KBW, 5), 100, false, NOW));
    _row("AL 255: window long over", _t(_c3a(0, NOW, KBW, 255), 100, true, NOW));
    _row("KB 0: stale AL cleared, no pay", _t(_c3a(0, NOW, SEED, 1), 5000, false, NOW));
    _row("A 0: no-op, C3 untouched", _t(_c3a(0, NOW, KBW & ~uint256(0xffff), 1), 5000, false, NOW));
    _row("vol 0: no-op", In(MARK, MARK, 0, _c3a(0, NOW, KBW, 1), NOW, DISP, false, false, NOW));
    _row("size floors to 0: no pay, no write", In(MARK, MARK, 1, _c3a(0, NOW, KBW, 1), NOW, DISP, true, false, NOW));
    _row("sell px clamps to 1 under the bump", In(1e15, MARK, _v(100), _c3a(0, NOW, KBW, 1), NOW, DISP, true, false, NOW));
    uint256 bigb = 5000 | (100 << 16) | (15 << 24) | (2 << 32) | (100 << 64) | (15 << 72);
    _row("floor + bump capped at MAXD", In(MARK, MARK, 1e30, _c3a(-1e6, NOW, bigb, 1), NOW - 20, 900_000, true, false, NOW));
    k = In(MARK, MARK, 1e30, _c3a(-1e6, NOW, bigb, 1), NOW - 20, 900_000, true, true, NOW);
    _row("coop under the MAXD floor: floor capped, no bump", k);
  }
}
