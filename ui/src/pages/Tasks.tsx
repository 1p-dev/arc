import { Search, Plus, LayoutGrid, List } from "lucide-react";
import { useState } from "react";
import PageShell from "@/components/PageShell";
import { DragDropContext, Droppable, Draggable, type DropResult } from "@hello-pangea/dnd";

interface Task {
  id: string;
  name: string;
  agent: string;
  date: string;
}

interface Column {
  id: string;
  title: string;
  color: string;
  bgClass: string;
  tasks: Task[];
}

const initialColumns: Column[] = [
  {
    id: "scheduled",
    title: "Scheduled",
    color: "bg-foreground",
    bgClass: "bg-muted/50",
    tasks: [
      { id: "1", name: "Weekly rollup", agent: "Research", date: "Fri 2/13 4pm" },
      { id: "2", name: "Budget check", agent: "Support", date: "Fri 2/13 12pm" },
      { id: "3", name: "Open threads review", agent: "Research", date: "Mon 2/16 1:30pm" },
      { id: "4", name: "Monthly rollup", agent: "Research", date: "Sun 3/1 10am" },
      { id: "5", name: "Daily synthesis", agent: "Research", date: "Fri 2/13 7pm" },
      { id: "6", name: "Intake processing", agent: "Research", date: "Fri 2/13 9am" },
    ],
  },
  { id: "queue", title: "Queue", color: "bg-info", bgClass: "bg-muted/50", tasks: [] },
  { id: "in-progress", title: "In Progress", color: "bg-warning", bgClass: "bg-muted/50", tasks: [] },
  {
    id: "done",
    title: "Done",
    color: "bg-success",
    bgClass: "bg-success/5",
    tasks: [
      { id: "7", name: "Intake processing", agent: "Research", date: "Thu 2/12 9am" },
      { id: "8", name: "Daily synthesis", agent: "Research", date: "Thu 2/12 7pm" },
      { id: "9", name: "Intake processing", agent: "Research", date: "Thu 2/12 2pm" },
      { id: "10", name: "Intake processing", agent: "Research", date: "Thu 2/12 7pm" },
    ],
  },
];

const tabs = ["Tasks", "Templates", "Recurring"];

export default function Tasks() {
  const [activeTab, setActiveTab] = useState("Tasks");
  const [columns, setColumns] = useState<Column[]>(initialColumns);

  const totalTasks = columns.reduce((sum, c) => sum + c.tasks.length, 0);
  const activeTasks = totalTasks - (columns.find((c) => c.id === "done")?.tasks.length ?? 0);

  const onDragEnd = (result: DropResult) => {
    const { source, destination } = result;
    if (!destination) return;
    if (source.droppableId === destination.droppableId && source.index === destination.index) return;

    setColumns((prev) => {
      const next = prev.map((col) => ({ ...col, tasks: [...col.tasks] }));
      const srcCol = next.find((c) => c.id === source.droppableId)!;
      const dstCol = next.find((c) => c.id === destination.droppableId)!;
      const [moved] = srcCol.tasks.splice(source.index, 1);
      dstCol.tasks.splice(destination.index, 0, moved);
      return next;
    });
  };

  const stickyHeader = (
    <div className="flex items-center gap-6 border-b border-border pt-4">
      {tabs.map((tab) => (
        <button
          key={tab}
          onClick={() => setActiveTab(tab)}
          className={`pb-3 text-sm font-medium border-b-2 transition-colors ${
            activeTab === tab
              ? "border-primary text-primary"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          {tab}
        </button>
      ))}
    </div>
  );

  return (
    <PageShell stickyHeader={stickyHeader}>
      <div className="space-y-6">
      <div className="flex items-center justify-end">
        <div className="flex items-center gap-2">
          <button className="p-2 rounded-lg border border-border bg-card hover:bg-accent text-muted-foreground transition-colors">
            <LayoutGrid className="w-4 h-4" />
          </button>
          <button className="p-2 rounded-lg border border-border bg-card hover:bg-accent text-muted-foreground transition-colors">
            <List className="w-4 h-4" />
          </button>
          <button className="flex items-center gap-2 px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-lg hover:opacity-90 transition-opacity">
            <Plus className="w-4 h-4" />
            New Task
          </button>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="relative max-w-xs flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <input
            type="text"
            placeholder="Search tasks..."
            className="w-full bg-card border border-border rounded-lg pl-9 pr-4 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
        <select className="bg-card border border-border rounded-lg px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring">
          <option>All agents</option>
          <option>Support</option>
          <option>Research</option>
          <option>Operations</option>
          <option>Writing</option>
        </select>
      </div>

      <DragDropContext onDragEnd={onDragEnd}>
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4 overflow-x-auto">
          {columns.map((col) => (
            <div key={col.id} className="space-y-3">
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${col.color}`} />
                <span className="text-sm font-semibold text-foreground">{col.title}</span>
                <span className="text-xs text-muted-foreground ml-auto">{col.tasks.length}</span>
              </div>
              <Droppable droppableId={col.id}>
                {(provided, snapshot) => (
                  <div
                    ref={provided.innerRef}
                    {...provided.droppableProps}
                    className={`space-y-2 min-h-[200px] rounded-lg p-2 transition-colors ${col.bgClass} ${
                      snapshot.isDraggingOver ? "ring-2 ring-primary/30" : ""
                    }`}
                  >
                    {col.tasks.length === 0 && !snapshot.isDraggingOver && (
                      <p className="text-xs text-muted-foreground text-center py-8">No tasks</p>
                    )}
                    {col.tasks.map((task, index) => (
                      <Draggable key={task.id} draggableId={task.id} index={index}>
                        {(provided, snapshot) => (
                          <div
                            ref={provided.innerRef}
                            {...provided.draggableProps}
                            {...provided.dragHandleProps}
                            className={`bg-card rounded-lg border border-border p-3 transition-shadow cursor-grab active:cursor-grabbing ${
                              snapshot.isDragging ? "shadow-lg ring-2 ring-primary/20" : "hover:shadow-sm"
                            }`}
                          >
                            <div className="text-sm font-medium text-card-foreground">{task.name}</div>
                            <div className="flex items-center gap-2 mt-2">
                              <div className="w-5 h-5 rounded-full bg-muted flex items-center justify-center text-[11px] font-medium text-muted-foreground">
                                {task.agent[0]}
                              </div>
                              <span className="text-xs text-muted-foreground">{task.agent}</span>
                              <span className="text-xs text-muted-foreground ml-auto">📅 {task.date}</span>
                            </div>
                          </div>
                        )}
                      </Draggable>
                    ))}
                    {provided.placeholder}
                    <button className="w-full py-2 text-xs text-muted-foreground hover:text-foreground transition-colors flex items-center justify-center gap-1">
                      <Plus className="w-3 h-3" />
                      Add task
                    </button>
                  </div>
                )}
              </Droppable>
            </div>
          ))}
        </div>
      </DragDropContext>
      </div>
    </PageShell>
  );
}
