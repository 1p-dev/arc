/**
 * The components-a registry: the catalogue's name for each of the twenty
 * primitive components, the display primitives added under DECISIONS 61
 * (Route, Rating), DECISIONS 67 (Mark), DECISIONS 86 (Table) and DECISIONS 92
 * (Chart), for the host to merge with registry-b (seam S8).
 */
import type { FC } from "react";
import Badge from "./Badge";
import Button from "./Button";
import Card from "./Card";
import Chart from "./Chart";
import CheckBox from "./CheckBox";
import ChoicePicker from "./ChoicePicker";
import Column from "./Column";
import DateTimeInput from "./DateTimeInput";
import Disclosure from "./Disclosure";
import Divider from "./Divider";
import FactList from "./FactList";
import Grid from "./Grid";
import Icon from "./Icon";
import Link from "./Link";
import List from "./List";
import Mark from "./Mark";
import Meter from "./Meter";
import OrgChart from "./OrgChart";
import Rating from "./Rating";
import Route from "./Route";
import Row from "./Row";
import Segmented from "./Segmented";
import Slider from "./Slider";
import Table from "./Table";
import Tabs from "./Tabs";
import Text from "./Text";
import TextField from "./TextField";
import type { ComponentProps } from "./contract";

/** The host's `AnyComponent` shape (host/registry.ts), so the slot takes this record as it is. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CardComponent = FC<ComponentProps<any>>;

/** The name the host's import slot expects (`host/registry.ts`). */
export const registryA: Readonly<Record<string, CardComponent>> = Object.freeze({
  Text,
  Icon,
  Row,
  Column,
  List,
  Card,
  Divider,
  Button,
  TextField,
  CheckBox,
  ChoicePicker,
  Slider,
  DateTimeInput,
  Badge,
  Link,
  Grid,
  FactList,
  Tabs,
  Disclosure,
  Segmented,
  Route,
  Rating,
  Mark,
  Table,
  Chart,
  OrgChart,
  Meter,
});

export default registryA;
