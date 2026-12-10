// SPDX-License-Identifier: MIT
pragma solidity =0.8.38;

import {Test, console} from "forge-std/Test.sol";
import {LayoutV14Lib as L} from "../../src/libraries/LayoutV14Lib.sol";
import {ImpactFloorLib as IF} from "../../src/libraries/ImpactFloorLib.sol";
import {ImpactFloorVectors as V} from "./ImpactFloorVectors.sol";

/// @notice Throwaway generator (not committed): `ImpactFloorLib.step` outputs for the SDK swap-bump
///         vectors, printed as JSON lines (`ROW {...}`), coop flag included.
contract SdkBumpVectorsTest is Test {
  uint256 internal constant NOW = 1_800_000_000;
  uint256 internal constant MARK = 3000e18;
  uint256 internal constant ODD = 1377248053845985067008; // WETH replay #3580 mark
  uint256 internal constant BOOK = 1e21 | (1e21 << 128);
  uint256 internal constant SEED = 1000 | (40 << 16) | (5 << 24) | (2 << 32) | (20_000 << 40);
  uint256 internal constant SBW = SEED | (10 << 64) | (5 << 72) | (1000 << 80);

  function _c3a(int256 d, uint256 tD, uint256 p, uint256 al) internal pure returns (uint256) {
    return (uint256(d) & 0xffffff) << L.C3_IMP_D | tD << L.C3_IMP_TD | p << L.C3_IMP_P | al << L.C3_IMP_AL | 0x1234;
  }

  function _v(uint256 u) internal pure returns (uint256) {
    return u * 1e15;
  }

  function _q(uint256 x) internal pure returns (string memory) {
    return string.concat('"', vm.toString(x), '"');
  }

  function _row(
    string memory name,
    uint256 px,
    uint256 mark,
    uint256 vol,
    uint256 s0,
    uint256 c3,
    uint256 obs,
    bool sell,
    bool coop,
    uint256 now_
  ) internal pure returns (uint256 c3n) {
    uint256 px1;
    (px1, c3n) = IF.step(px, mark, vol, s0, c3, obs, sell, coop, now_);
    string memory a = string.concat(
      'ROW {"name":"', name, '","px":', _q(px), ',"mark":', _q(mark), ',"vol":', _q(vol), ',"s0":', _q(s0)
    );
    string memory b = string.concat(
      ',"c3":', _q(c3), ',"obs":', _q(obs), ',"selling":', sell ? "true" : "false", ',"coop":', coop ? "true" : "false"
    );
    console.log(string.concat(a, b, ',"now":', _q(now_), ',"px1":', _q(px1), ',"c3n":', _q(c3n), "}"));
  }

  function test_emit_vectors() public pure {
    // the committed vector rows, coop = false, re-evaluated here
    uint256[10][] memory v = V.all();
    for (uint256 i; i < v.length; ++i) {
      (uint256 px1, uint256 c3n) = IF.step(v[i][0], v[i][1], v[i][2], v[i][3], v[i][4], v[i][5], v[i][6] == 1, false, v[i][7]);
      require(px1 == v[i][8] && c3n == v[i][9], "committed vector");
    }
    console.log(string.concat("VEC ", vm.toString(v.length)));

    // arming
    uint256 armed = _row("arm: u 2000 >= UA buys at rest, own arm free, AL 1", MARK, MARK, _v(2000), BOOK, _c3a(0, NOW - 30, SBW, 0), NOW, false, false, NOW);
    _row("arm: u = UA exactly arms", MARK, MARK, _v(1000), BOOK, _c3a(0, NOW - 30, SBW, 0), NOW, true, false, NOW);
    _row("below UA at rest: no pay, no arm", MARK, MARK, _v(999), BOOK, _c3a(0, NOW - 30, SBW, 0), NOW, false, false, NOW);
    _row("UA 0: any nonzero size arms", MARK, MARK, _v(1), BOOK, _c3a(0, NOW - 30, SEED | (10 << 64) | (5 << 72), 0), NOW, true, false, NOW);
    // decay chain: sub-UA swaps after the arm, each from the previous C3', alternating sides
    uint256 c = armed;
    for (uint256 dt; dt < 7; ++dt) {
      c = _row(string.concat("decay chain: sub-UA swap at dt ", vm.toString(dt)), MARK, MARK, _v(100), BOOK, c, NOW + dt, dt % 2 == 1, false, NOW + dt);
    }
    // same tx / same second
    _row("same tx: second swap pays full B (sell)", MARK, MARK, _v(100), BOOK, _c3a(0, NOW, SBW, 1), NOW, true, false, NOW);
    _row("same tx: second arming swap pays full B, AL 1", MARK, MARK, _v(5000), BOOK, _c3a(0, NOW, SBW, 1), NOW, false, false, NOW);
    _row("re-arm at dt 3 pays the old arm, AL 1", MARK, MARK, _v(5000), BOOK, _c3a(0, NOW, SBW, 1), NOW + 3, true, false, NOW + 3);
    _row("window over at dt = SW: no pay, AL 0", MARK, MARK, _v(100), BOOK, _c3a(0, NOW, SBW, 1), NOW + 5, false, false, NOW + 5);
    _row("window over, u >= UA re-arms without paying", MARK, MARK, _v(2000), BOOK, _c3a(0, NOW, SBW, 1), NOW + 9, false, false, NOW + 9);
    // coop
    _row("coop: sub-UA fill on an armed leg pays none, carries AL 2", MARK, MARK, _v(100), BOOK, _c3a(0, NOW, SBW, 1), NOW + 1, false, true, NOW + 1);
    _row("coop: u >= UA arms without paying", MARK, MARK, _v(2000), BOOK, _c3a(0, NOW - 30, SBW, 0), NOW, true, true, NOW);
    _row("coop: floor still charged, bump exempt (buy u 30%)", MARK, MARK, _v(300_000), BOOK, _c3a(0, NOW, SBW, 1), NOW - 1, false, true, NOW + 1);
    _row("public twin of the coop floor row pays floor + bump", MARK, MARK, _v(300_000), BOOK, _c3a(0, NOW, SBW, 1), NOW - 1, false, false, NOW + 1);
    // state edges
    _row("clock before tA reads dt 0: full B", MARK, MARK, _v(100), BOOK, _c3a(0, NOW, SBW, 1), NOW - 1, false, false, NOW - 1);
    _row("AL past tD + 1: no arm read", MARK, MARK, _v(100), BOOK, _c3a(0, 3, SBW, 5), NOW, false, false, NOW);
    _row("AL 255: window long over", MARK, MARK, _v(100), BOOK, _c3a(0, NOW, SBW, 255), NOW, true, false, NOW);
    _row("SB 0: stale AL cleared, no pay", MARK, MARK, _v(5000), BOOK, _c3a(0, NOW, SEED, 1), NOW, false, false, NOW);
    _row("A 0: no-op, C3 untouched", MARK, MARK, _v(5000), BOOK, _c3a(0, NOW, SBW & ~uint256(0xffff), 1), NOW, false, false, NOW);
    _row("vol 0: no-op", MARK, MARK, 0, BOOK, _c3a(0, NOW, SBW, 1), NOW, false, false, NOW);
    _row("size floors to 0: no pay, no write", MARK, MARK, 1, BOOK, _c3a(0, NOW, SBW, 1), NOW, true, false, NOW);
    // rounding and caps
    _row("ceilings SB 50 SW 15 at dt 7 on an odd mark (ceil)", ODD - 7, ODD, _v(100), BOOK, _c3a(0, NOW, SEED | (50 << 64) | (15 << 72) | (1000 << 80), 1), NOW + 7, true, false, NOW + 7);
    _row("odd mark dt 2 buy (ceil)", ODD + 3, ODD, _v(100), BOOK, _c3a(0, NOW, SBW, 1), NOW + 2, false, false, NOW + 2);
    _row("restore inside |D| is free of floor, pays bump", MARK, MARK, _v(100_000), BOOK, _c3a(300_000, NOW, SBW, 1), NOW, true, false, NOW + 1);
    _row("sell px clamps to 1 under the bump", 1e15, MARK, _v(100), BOOK, _c3a(0, NOW, SBW, 1), NOW, true, false, NOW);
    uint256 bigb = 5000 | (100 << 16) | (15 << 24) | (2 << 32) | (50 << 64) | (15 << 72);
    _row("floor + bump capped at MAXD", MARK, MARK, 1e30, BOOK, _c3a(-1e6, NOW, bigb, 1), NOW - 20, true, false, NOW);
    _row("coop under the MAXD floor: floor capped, no bump", MARK, MARK, 1e30, BOOK, _c3a(-1e6, NOW, bigb, 1), NOW - 20, true, true, NOW);
  }
}
