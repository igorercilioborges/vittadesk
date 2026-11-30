import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { brl } from '@/lib/finance';

export function Kpi({label,amount,children}:{label:string;amount?:number;children:ReactNode}) {
  return <article className="card finance-kpi"><span className="tile-icon blue">{children}</span>
    <div><span>{label}</span><strong>{amount===undefined?'—':brl(amount)}</strong></div>
  </article>;
}
export function Pagination({page,more,pending,change}:{page:number;more:boolean;pending:boolean;change:(page:number)=>void}) {
  if (!page&&!more) return null;
  return <div className="finance-pagination">
    <Button aria-label="Página anterior" disabled={!page||pending} onClick={()=>change(page-1)}><ChevronLeft size={16}/></Button>
    <span>Página {page+1}</span>
    <Button aria-label="Próxima página" disabled={!more||pending} onClick={()=>change(page+1)}><ChevronRight size={16}/></Button>
  </div>;
}
