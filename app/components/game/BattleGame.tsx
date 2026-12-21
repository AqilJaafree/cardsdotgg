"use client";
import { MainMenu } from "./GameMenu";
import HomeScreen from "./HomeScreen";
import PracticeBattle from "./PracticeBattle";

/** The NEAR home screen. */
export default function BattleGame() {
  return <HomeScreen Menu={MainMenu} Practice={PracticeBattle} />;
}
