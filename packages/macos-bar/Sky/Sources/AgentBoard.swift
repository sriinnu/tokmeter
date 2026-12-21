import SwiftUI

struct Participant: Decodable, Hashable {
    let project, provider, name, group: String
    let child: Bool
    let tokens, responses: Int
    let cost: Double
}

private struct Balance {
    var tokens = 0, responses = 0
    var cost = 0.0
    init(_ rows: [Participant]) {
        for p in rows { tokens += p.tokens; responses += p.responses; cost += p.cost }
    }
}

struct AgentBoard: View {
    @ObservedObject var loader: TokmeterLoader
    let theme: AppTheme
    enum Dimension: String, CaseIterable { case provider = "Providers", group = "Teams & runs", project = "Projects" }
    @State private var by: Dimension = .provider
    @State private var project = ""
    @State private var childrenOnly = false
    @State private var query = ""
    @State private var folded = Set<String>()
    private var bg: BackgroundMode { theme.backgroundMode }
    private var ink: Color { bg.primaryTextColor }
    private var muted: Color { bg.secondaryTextColor }
    private var accent: Color { bg.isLight ? ink : theme.colors.accent }
    private var plate: Color { ink.opacity(bg.isLight ? 0.052 : 0.065) }
    private var data: [Participant] { loader.source.people }
    private var projects: [String] { Set(data.map(\.project)).sorted() }
    private var selected: [Participant] {
        let q = query.trimmingCharacters(in:.whitespacesAndNewlines)
        return data.filter { r in
            (project.isEmpty || r.project == project) && (!childrenOnly || r.child) &&
            (q.isEmpty || [r.name, r.project, ProviderLogos.displayName(r.provider), r.group].contains { $0.localizedCaseInsensitiveContains(q) })
        }
    }
    private func key(_ p:Participant) -> String {
        switch by {
        case .provider: return ProviderLogos.displayName(p.provider)
        case .project: return p.project
        case .group: return p.group
        }
    }
    private func card(_ label:String,_ b:Balance,_ tint:Color) -> some View {
        VStack(alignment:.leading,spacing:6) {
            Text(label.uppercased()).font(.system(size:10,weight:.bold)).tracking(1).foregroundStyle(tint)
            Text(Fmt.number(b.tokens) + " tokens").font(.system(size:21,weight:.semibold,design:.rounded))
                .lineLimit(1).minimumScaleFactor(0.7).help("\(b.tokens.formatted()) tokens")
            Text(Fmt.money(b.cost) + "  ·  " + Fmt.count(b.responses,"response")).font(.system(size:12)).foregroundStyle(muted)
                .lineLimit(1).minimumScaleFactor(0.75)
        }.monospacedDigit().frame(maxWidth:.infinity,alignment:.leading).padding(14)
            .background(plate,in:RoundedRectangle(cornerRadius:12))
    }
    private func amounts(_ b:Balance, bold:Bool) -> some View {
        HStack(spacing:10) {
            Text(b.responses.formatted()).frame(width:74,alignment:.trailing)
            Text(b.tokens.formatted()).frame(width:118,alignment:.trailing)
            Text(Fmt.moneyExact(b.cost)).frame(width:102,alignment:.trailing).foregroundStyle(bold ? accent : ink)
        }.monospacedDigit().font(.system(size:bold ? 13 : 12,weight:bold ? .semibold : .regular))
         .lineLimit(1).minimumScaleFactor(0.7)
    }
    private func heading(_ title:String,_ rows:[Participant]) -> some View {
        Button {
            if !folded.insert(title).inserted { folded.remove(title) }
        } label: {
            HStack(spacing:9) {
                Image(systemName:folded.contains(title) ? "chevron.right" : "chevron.down").frame(width:11)
                if by == .provider { ProviderMark(provider:rows[0].provider,size:18,color:accent) }
                else { Image(systemName: by == .project ? "folder" : "person.3").foregroundStyle(accent) }
                Text(title).font(.system(size:14,weight:.semibold)).lineLimit(1).truncationMode(.middle)
                Text(String(rows.count)).font(.caption).foregroundStyle(muted)
                Spacer(minLength:4)
                amounts(Balance(rows),bold:true)
            }.padding(.horizontal,12).padding(.vertical,11).background(plate,in:RoundedRectangle(cornerRadius:9))
        }.buttonStyle(.plain).help("Show or hide participants")
    }
    private func row(_ r:Participant) -> some View {
        HStack(spacing:10) {
            ProviderMark(provider:r.provider,size:16,color:r.child ? accent : muted)
            VStack(alignment:.leading,spacing:3) {
                HStack(spacing:6) {
                    Text(r.name).font(.system(size:13,weight:.medium)).lineLimit(1).truncationMode(.middle)
                    if r.child { Text("Subagent").foregroundStyle(accent).font(.system(size:10,weight:.semibold)) }
                }
                Text([r.project,ProviderLogos.displayName(r.provider),r.group].joined(separator:"  ·  "))
                    .foregroundStyle(muted).font(.system(size:11)).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength:3)
            amounts(Balance([r]),bold:false)
        }.padding(.leading,26).padding(.trailing,12).padding(.vertical,8)
        .overlay(alignment:.bottom) { Rectangle().fill(ink.opacity(0.085)).frame(height:1) }
        .help([r.name,r.project,ProviderLogos.displayName(r.provider),r.group].joined(separator:" · "))
    }
    var body: some View {
        let rows = selected
        let groups = Dictionary(grouping: rows,by:key)
        let order = groups.keys.sorted { Balance(groups[$0]!).tokens > Balance(groups[$1]!).tokens }
        VStack(alignment:.leading,spacing:14) {
            HStack {
                VStack(alignment:.leading,spacing:4) {
                    Text("Agents").font(.system(size:32,weight:.semibold,design:theme.celestial ? .serif : .rounded))
                    Text(loader.source.caption + "   ·   Each response counts once.").foregroundStyle(muted).font(.callout)
                }
                Spacer()
                Picker("Project",selection:$project) {
                    Text("All projects").tag("")
                    ForEach(projects,id:\.self) { Text($0).tag($0) }
                }.frame(maxWidth:246)
            }
            HStack(spacing:10) {
                card("Selected total",Balance(rows),accent)
                card("Main",Balance(rows.filter{ !$0.child }),ink)
                card("Subagents",Balance(rows.filter(\.child)),accent)
            }
            HStack(spacing:12) {
                Picker("Group by",selection:$by) {
                    ForEach(Dimension.allCases,id:\.self){ Text($0.rawValue).tag($0) }
                }.pickerStyle(.segmented).labelsHidden().fixedSize()
                Toggle("Subagents only",isOn:$childrenOnly).toggleStyle(.checkbox).fixedSize()
                TextField("Filter agents",text:$query).textFieldStyle(.roundedBorder)
            }.onChange(of:by) { _,_ in folded.removeAll() }
            Text("Team and swarm names come from recorded labels. Runs group linked sessions. Unlinked sources stay separate.")
                .font(.system(size:12)).foregroundStyle(muted).fixedSize(horizontal:false,vertical:true)
            HStack(spacing:10) {
                Text("PARTICIPANTS").tracking(1)
                Spacer()
                Text("Responses").frame(width:74,alignment:.trailing)
                Text("Tokens").frame(width:118,alignment:.trailing)
                Text("Cost").frame(width:102,alignment:.trailing)
            }.font(.system(size:11,weight:.semibold)).foregroundStyle(muted).padding(.horizontal,12)
            ScrollView {
                LazyVStack(alignment:.leading,spacing:0) {
                    if rows.isEmpty { Text("No matching agents").foregroundStyle(muted).padding() }
                    ForEach(order,id:\.self) { title in
                        let slice = groups[title]!.sorted{ $0.tokens > $1.tokens }
                        heading(title,slice).padding(.top,5)
                        if !folded.contains(title) {
                            ForEach(slice,id:\.self) { r in row(r) }
                        }
                    }
                }
            }
        }.foregroundStyle(ink).padding(22)
    }
}
