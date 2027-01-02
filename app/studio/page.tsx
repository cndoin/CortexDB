import type {Metadata} from "next";
import Studio from "./studio";
import "./studio.css";
import "./conversation.css";

export const metadata:Metadata={title:"CortexDB · Studio"};
export default function StudioPage(){return <Studio/>;}
